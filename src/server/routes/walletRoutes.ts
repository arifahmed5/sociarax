import { Router, Request, Response } from 'express';
import { getDbPool } from '../db';
import { requireUserAuth, requireAdminAuth } from '../auth';
import { 
  paymentSubmissionLimiter, 
  walletConcurrencyLimiter, 
  walletSensitiveLimiter 
} from '../security/rateLimiter';
import { getFirestoreHealth } from '../firestore/firestoreSqlBridge';

export const walletRouter = Router();

// ==========================================
// USER WALLET & DEPOSIT REQUESTS
// ==========================================

/**
 * GET /api/wallet/transactions
 * User view of their own wallet ledger
 */
walletRouter.get('/transactions', requireUserAuth, async (req: Request, res: Response): Promise<void> => {
  const user = (req as any).user;
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  try {
    const result = await db.query(`
      SELECT 
        id, 
        type, 
        amount, 
        balance_before, 
        balance_after, 
        currency, 
        reference_type, 
        reference_id, 
        description, 
        created_at
      FROM wallet_transactions
      WHERE user_id = $1
      ORDER BY id DESC
      LIMIT 100
    `, [user.id]);

    const depositRequests = await db.query(`
      SELECT 
        id, 
        amount, 
        payment_method, 
        utr_number, 
        status, 
        rejection_reason, 
        created_at, 
        approved_at
      FROM payment_requests
      WHERE user_id = $1
      ORDER BY id DESC
      LIMIT 50
    `, [user.id]);

    res.json({
      success: true,
      currentBalance: user.walletBalance,
      transactions: result.rows.map(row => {
        let displayType = row.type;
        let displayDesc = row.description;

        if (row.reference_type === 'referral_reward' || row.type === 'REFERRAL_BONUS') {
          displayType = 'SociaraX Bonus';
          displayDesc = (row.description || 'SociaraX Referral Bonus Reward').replace(/Admin Adjustment:?/gi, 'SociaraX Bonus:').replace(/Referral Reward:?/gi, 'SociaraX Reward:');
        } else if (row.type === 'ADMIN_ADJUSTMENT') {
          displayType = 'Wallet Credit';
          displayDesc = (row.description || 'SociaraX Wallet Credit').replace(/Admin Adjustment:?/gi, 'SociaraX Credit:');
        }

        // Cleanse any internal provider/upstream terminology from customer wallet view
        if (displayDesc) {
          displayDesc = displayDesc
            .replace(/\(Provider rejected order\)/gi, '(Order unfulfilled - balance refunded)')
            .replace(/\(Provider connection failure:[^)]*\)/gi, '(Order unfulfilled - balance refunded)')
            .replace(/\(Provider status:[^)]*\)/gi, '(Order cancelled - balance refunded)')
            .replace(/\(Upstream provider status:[^)]*\)/gi, '(Order cancelled - balance refunded)')
            .replace(/\(Watchdog auto-refund for order status:[^)]*\)/gi, '(Order cancelled - balance refunded)')
            .replace(/\bLuvSMM\b/gi, 'SociaraX')
            .replace(/\bupstream provider\b/gi, 'system')
            .replace(/\bprovider\b/gi, 'network');
        }

        return {
          id: row.id,
          type: displayType,
          amount: parseFloat(row.amount),
          balanceBefore: parseFloat(row.balance_before),
          balanceAfter: parseFloat(row.balance_after),
          currency: row.currency,
          referenceType: row.reference_type,
          referenceId: row.reference_id,
          description: displayDesc,
          createdAt: row.created_at
        };
      }),
      depositRequests: depositRequests.rows.map(row => ({
        id: row.id,
        amount: parseFloat(row.amount),
        method: row.payment_method,
        utr: row.utr_number,
        status: row.status,
        rejectionReason: row.rejection_reason,
        createdAt: row.created_at,
        approvedAt: row.approved_at
      }))
    });
  } catch (err: any) {
    console.error('[WALLET TRANSACTIONS ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to retrieve transactions' });
  }
});

/**
 * POST /api/wallet/deposit
 * User submits a deposit / UTR verification request.
 * Automatically verifies and credits wallet immediately if auto-approve is active or user is admin.
 */
walletRouter.post('/deposit', requireUserAuth, paymentSubmissionLimiter, walletConcurrencyLimiter, async (req: Request, res: Response): Promise<void> => {
  const user = (req as any).user;
  const { amount, paymentMethod, utrNumber, payerDetails } = req.body;

  if (!amount || !paymentMethod || !utrNumber) {
    res.status(400).json({ success: false, error: 'Amount, payment method, and UTR/Transaction ID are required.' });
    return;
  }

  const cleanAmount = parseFloat(String(amount));
  const cleanUtr = String(utrNumber).trim().toUpperCase();
  const cleanMethod = String(paymentMethod).trim();

  if (isNaN(cleanAmount) || cleanAmount < 10) {
    res.status(400).json({ success: false, error: 'Minimum deposit amount is ₹10.' });
    return;
  }

  if (cleanUtr.length < 5 || cleanUtr.length > 50) {
    res.status(400).json({ success: false, error: 'Please enter a valid 12-digit UPI UTR or Transaction reference number.' });
    return;
  }

  const health = getFirestoreHealth();
  if (health.status === 'degraded') {
    res.status(503).json({
      success: false,
      error: 'Deposit processing is temporarily paused for database maintenance. Please try again shortly.'
    });
    return;
  }

  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  try {
    // Check if UTR was already submitted
    const existingUtr = await db.query(
      'SELECT id, status, created_at FROM payment_requests WHERE utr_number = $1',
      [cleanUtr]
    );

    if (existingUtr.rowCount && existingUtr.rowCount > 0) {
      res.status(400).json({ 
        success: false, 
        error: 'This UTR / Transaction ID has already been submitted. If you believe this is an error, please contact support.' 
      });
      return;
    }

    // STRICT REQUIREMENT:
    // Every deposit must be submitted with status 'pending' awaiting admin review.
    // User wallet balance is NEVER credited automatically without admin approval!
    const insertRes = await db.query(`
      INSERT INTO payment_requests (
        user_id, amount, currency, payment_method, utr_number, payer_vpa_or_account, status
      )
      VALUES ($1, $2, 'INR', $3, $4, $5, 'pending')
      RETURNING id, amount, payment_method, utr_number, status, created_at
    `, [
      user.id,
      cleanAmount,
      cleanMethod,
      cleanUtr,
      payerDetails ? String(payerDetails).trim() : null
    ]);

    const createdPayment = insertRes.rows[0];

    res.json({
      success: true,
      pending: true,
      instantCredited: false,
      message: 'Deposit request submitted successfully! Your payment is pending verification and will be credited to your wallet once approved by our verification team.',
      request: createdPayment,
      payment: createdPayment
    });
  } catch (err: any) {
    console.error('[DEPOSIT SUBMISSION ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to submit payment request: ' + (err.message || 'Server error') });
  }
});


// ==========================================
// ADMIN PAYMENT VERIFICATION & WALLET ADJUSTMENT
// ==========================================

/**
 * GET /api/admin/payments/pending
 * List all pending payment requests awaiting admin approval
 */
walletRouter.get(['/admin/pending', '/pending'], requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  try {
    const result = await db.query(`
      SELECT 
        p.id,
        p.user_id,
        u.username,
        u.email,
        u.wallet_balance AS current_user_balance,
        p.amount,
        p.currency,
        p.payment_method,
        p.utr_number,
        p.payer_vpa_or_account,
        p.status,
        p.created_at
      FROM payment_requests p
      JOIN users u ON p.user_id = u.id
      WHERE p.status = 'pending'
      ORDER BY p.id ASC
    `);

    res.json({
      success: true,
      pendingPayments: result.rows.map((row, idx) => ({
        id: row.id !== undefined && row.id !== null ? Number(row.id) : (idx + 1),
        userId: row.user_id !== undefined && row.user_id !== null ? Number(row.user_id) : 0,
        username: row.username || 'user',
        email: row.email || '',
        currentUserBalance: parseFloat(row.current_user_balance || 0) || 0,
        amount: parseFloat(row.amount || 0) || 0,
        currency: row.currency || 'INR',
        method: row.payment_method || 'manual',
        utr: row.utr_number || '',
        payerDetails: row.payer_vpa_or_account || '',
        status: row.status || 'pending',
        createdAt: row.created_at || new Date().toISOString()
      }))
    });
  } catch (err: any) {
    console.error('[ADMIN PENDING PAYMENTS ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to retrieve pending payments' });
  }
});

/**
 * GET /api/admin/payments/history
 * Complete payment approval / rejection history
 */
walletRouter.get(['/admin/history', '/history'], requireAdminAuth, async (req: Request, res: Response): Promise<void> => {
  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  try {
    const { status, search } = req.query;

    let query = `
      SELECT 
        p.id,
        p.user_id,
        u.username,
        u.email,
        p.amount,
        p.currency,
        p.payment_method,
        p.utr_number,
        p.payer_vpa_or_account,
        p.status,
        p.rejection_reason,
        p.approved_by_admin_id,
        p.approved_at,
        p.created_at
      FROM payment_requests p
      JOIN users u ON p.user_id = u.id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (status && status !== 'all') {
      params.push(String(status).toLowerCase());
      query += ` AND LOWER(p.status) = $${params.length}`;
    }

    if (search) {
      params.push(`%${String(search).trim()}%`);
      query += ` AND (p.utr_number ILIKE $${params.length} OR u.username ILIKE $${params.length} OR u.email ILIKE $${params.length})`;
    }

    query += ' ORDER BY p.id DESC LIMIT 200';

    const result = await db.query(query, params);

    res.json({
      success: true,
      history: result.rows.map((row, idx) => ({
        id: row.id !== undefined && row.id !== null ? Number(row.id) : (idx + 1),
        userId: row.user_id !== undefined && row.user_id !== null ? Number(row.user_id) : 0,
        username: row.username || 'user',
        email: row.email || '',
        amount: parseFloat(row.amount || 0) || 0,
        currency: row.currency || 'INR',
        method: row.payment_method || 'manual',
        utr: row.utr_number || '',
        payerDetails: row.payer_vpa_or_account || '',
        status: row.status || 'approved',
        rejectionReason: row.rejection_reason || null,
        approvedByAdminId: row.approved_by_admin_id || null,
        approvedAt: row.approved_at || null,
        createdAt: row.created_at || new Date().toISOString()
      }))
    });
  } catch (err: any) {
    console.error('[ADMIN PAYMENT HISTORY ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to retrieve payment history' });
  }
});

/**
 * POST /api/admin/payments/:id/approve
 * Admin approves pending payment.
 * ATOMIC TRANSACTION:
 * - Checks status is 'pending'
 * - Updates status to 'approved'
 * - Credits user wallet
 * - Creates wallet transaction ledger record
 * - Idempotent: Can never double-credit.
 */
walletRouter.post(['/admin/:id/approve', '/:id/approve'], requireAdminAuth, walletSensitiveLimiter, async (req: Request, res: Response): Promise<void> => {
  const admin = (req as any).admin;
  const paymentId = parseInt(req.params.id, 10);

  if (isNaN(paymentId)) {
    res.status(400).json({ success: false, error: 'Invalid payment ID' });
    return;
  }

  const health = getFirestoreHealth();
  if (health.status === 'degraded') {
    res.status(503).json({
      success: false,
      error: 'Payment approval is temporarily paused for database maintenance. Please try again shortly.'
    });
    return;
  }

  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // 1. Lock payment request row
    const payRes = await client.query(
      'SELECT id, user_id, amount, currency, utr_number, payment_method, status FROM payment_requests WHERE id = $1 FOR UPDATE',
      [paymentId]
    );

    if (payRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ success: false, error: 'Payment request not found.' });
      return;
    }

    const payment = payRes.rows[0];

    if (payment.status !== 'pending') {
      await client.query('ROLLBACK');
      res.status(400).json({ 
        success: false, 
        error: `Payment has already been processed with status: ${payment.status.toUpperCase()}. Cannot approve again.` 
      });
      return;
    }

    const depositAmount = parseFloat(payment.amount);
    if (!Number.isFinite(depositAmount) || depositAmount <= 0) {
      await client.query('ROLLBACK');
      res.status(400).json({ success: false, error: 'Invalid deposit amount on payment request.' });
      return;
    }

    // 2. Lock user row and fetch balance
    const userRes = await client.query(
      'SELECT id, username, wallet_balance FROM users WHERE id = $1 FOR UPDATE',
      [payment.user_id]
    );

    if (userRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ success: false, error: 'Associated user account not found.' });
      return;
    }

    const user = userRes.rows[0];
    const balanceBefore = parseFloat(user.wallet_balance);
    if (!Number.isFinite(balanceBefore)) {
      await client.query('ROLLBACK');
      res.status(422).json({ success: false, error: 'Corrupted user wallet balance detected. Approval aborted for safety.' });
      return;
    }
    const balanceAfter = parseFloat((balanceBefore + depositAmount).toFixed(4));
    const adminActorId = Number.isFinite(Number(admin?.id)) ? Number(admin.id) : null;

    let walletUpdated = false;
    let paymentUpdated = false;

    try {
      // 3. Update User Wallet
      const walletUpdRes = await client.query(
        'UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [balanceAfter, user.id]
      );
      if (!walletUpdRes.rowCount || walletUpdRes.rowCount !== 1) {
        throw new Error('Failed to update customer wallet balance');
      }
      walletUpdated = true;

      // 4. Update Payment Request status
      const payUpdRes = await client.query(`
        UPDATE payment_requests 
        SET 
          status = 'approved',
          approved_by_admin_id = $1,
          approved_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
      `, [adminActorId, paymentId]);
      if (!payUpdRes.rowCount || payUpdRes.rowCount !== 1) {
        throw new Error('Failed to update payment request status');
      }
      paymentUpdated = true;

      // 5. Create Wallet Transaction Ledger Entry
      const txInsRes = await client.query(`
        INSERT INTO wallet_transactions (
          user_id, type, amount, balance_before, balance_after, currency,
          reference_type, reference_id, description, admin_id
        )
        VALUES ($1, 'DEPOSIT_APPROVED', $2, $3, $4, 'INR', 'payment_request', $5, $6, $7)
      `, [
        user.id,
        depositAmount,
        balanceBefore,
        balanceAfter,
        String(paymentId),
        `Deposit Approved - ${payment.payment_method} (UTR: ${payment.utr_number})`,
        adminActorId
      ]);
      if (!txInsRes.rowCount || txInsRes.rowCount !== 1) {
        throw new Error('Failed to record wallet transaction ledger entry');
      }
    } catch (innerErr: any) {
      const innerMsg = String(innerErr?.message || innerErr || '');
      const isQuotaInner = innerMsg.includes('RESOURCE_EXHAUSTED') || innerMsg.includes('Quota');
      // Compensate immediately for backends without multi-statement rollback
      if (!isQuotaInner) {
        if (paymentUpdated) {
          await client.query(
            "UPDATE payment_requests SET status = 'pending', approved_by_admin_id = $1, approved_at = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3",
            [null, null, paymentId]
          ).catch(() => {});
        }
        if (walletUpdated) {
          await client.query(
            'UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
            [balanceBefore, user.id]
          ).catch(() => {});
        }
      }
      throw innerErr;
    }

    // 6. Referral Reward Processing: Check if this user was referred and this is their first qualifying deposit
    try {
      const userRefCheck = await client.query('SELECT referred_by_id FROM users WHERE id = $1', [user.id]);
      const referrerId = userRefCheck.rows[0]?.referred_by_id;

      if (referrerId && Number(referrerId) !== Number(user.id)) {
        // Check if referral reward was already given for this user (globally or for this referrer)
        const existingReward = await client.query(
          'SELECT id FROM referral_rewards WHERE referred_user_id = $1',
          [user.id]
        );

        if (existingReward.rowCount === 0) {
          // Check system settings for referral bonus and min deposit
          const settingsRes = await client.query(
            "SELECT key, value FROM system_settings WHERE key IN ('referral_enabled', 'referral_bonus_amount', 'referral_min_deposit')"
          );
          const refSettings: Record<string, string> = {};
          for (const row of settingsRes.rows) {
            refSettings[row.key] = row.value;
          }

          const isRefEnabled = refSettings.referral_enabled !== 'false';
          const minDepositReq = parseFloat(refSettings.referral_min_deposit || '100.0');
          const bonusAmt = parseFloat(refSettings.referral_bonus_amount || '25.0');

          if (isRefEnabled && depositAmount >= minDepositReq && bonusAmt > 0) {
            // Lock referrer and credit bonus
            const referrerRes = await client.query(
              'SELECT id, username, wallet_balance FROM users WHERE id = $1 FOR UPDATE',
              [referrerId]
            );

            if (referrerRes.rowCount && referrerRes.rowCount > 0) {
              const referrer = referrerRes.rows[0];
              const refBalBefore = parseFloat(referrer.wallet_balance);
              if (Number.isFinite(refBalBefore)) {
                const refBalAfter = parseFloat((refBalBefore + bonusAmt).toFixed(4));

                await client.query(
                  'UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
                  [refBalAfter, referrerId]
                );

                // Record referral reward
                await client.query(`
                  INSERT INTO referral_rewards (
                    referrer_id, referred_user_id, bonus_amount, currency, status, deposit_id, notes
                  )
                  VALUES ($1, $2, $3, 'INR', 'credited', $4, $5)
                `, [
                  referrerId,
                  user.id,
                  bonusAmt,
                  paymentId,
                  `SociaraX Referral Bonus for inviting @${user.username} (Deposit: ₹${depositAmount})`
                ]);

                // Record wallet transaction for referrer with clean SociaraX naming
                await client.query(`
                  INSERT INTO wallet_transactions (
                    user_id, type, amount, balance_before, balance_after, currency,
                    reference_type, reference_id, description, admin_id
                  )
                  VALUES ($1, 'REFERRAL_BONUS', $2, $3, $4, 'INR', 'referral_reward', $5, $6, $7)
                `, [
                  referrerId,
                  bonusAmt,
                  refBalBefore,
                  refBalAfter,
                  String(paymentId),
                  `SociaraX Reward: ₹${bonusAmt} bonus credited for inviting @${user.username}!`,
                  adminActorId
                ]);

                console.log(`[REFERRAL SYSTEM] Successfully credited ₹${bonusAmt} referral reward to user #${referrerId} (${referrer.username}) for user #${user.id}'s deposit`);
              }
            }
          }
        }
      }
    } catch (refErr) {
      console.warn('[REFERRAL BONUS AUTO-CREDIT NOTICE]:', refErr);
    }

    await client.query('COMMIT');

    res.json({
      success: true,
      message: `Successfully approved ₹${depositAmount.toFixed(2)} deposit for ${user.username}. New balance: ₹${balanceAfter.toFixed(2)}`,
      paymentId,
      userId: user.id,
      newBalance: balanceAfter
    });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    const errMsg = String(err?.message || err || '');
    console.error('[PAYMENT APPROVAL ERROR]:', errMsg);
    if (errMsg.includes('RESOURCE_EXHAUSTED') || errMsg.includes('Quota')) {
      res.status(503).json({
        success: false,
        error: 'Firestore daily free-tier quota exceeded. Quota resets automatically at midnight Pacific Time.'
      });
      return;
    }
    res.status(500).json({ success: false, error: 'Failed to approve payment' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/admin/payments/:id/reject and /api/admin/payments/admin/:id/reject
 * Admin rejects payment request.
 * - Normal reasons: Leaves user account active, updates payment to rejected.
 * - Fraud / Scam reason: Rejects payment, suspends user account, stores audit trail, sends warning email.
 */
const handleRejectPayment = async (req: Request, res: Response): Promise<void> => {
  const admin = (req as any).admin;
  const paymentId = parseInt(req.params.id, 10);
  const { reason = 'Invalid UTR or payment not received in bank account' } = req.body;

  if (isNaN(paymentId)) {
    res.status(400).json({ success: false, error: 'Invalid payment ID' });
    return;
  }

  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  try {
    const payRes = await db.query(
      'SELECT id, user_id, amount, currency, utr_number, payment_method, status FROM payment_requests WHERE id = $1',
      [paymentId]
    );

    if (payRes.rowCount === 0) {
      res.status(404).json({ success: false, error: 'Payment request not found.' });
      return;
    }

    const payment = payRes.rows[0];

    if (payment.status !== 'pending') {
      res.status(400).json({ success: false, error: `Payment is already ${payment.status}.` });
      return;
    }

    const cleanReason = String(reason || '').trim();
    const isFraud = cleanReason.toLowerCase() === 'fraud / scam' || cleanReason.toLowerCase() === 'fraud/scam';
    const adminActorId = Number.isFinite(Number(admin?.id)) ? Number(admin.id) : null;

    // 1. NORMAL REJECTION (Existing behavior preserved):
    // Normal payment rejection reasons must continue working exactly as before.
    if (!isFraud) {
      await db.query(`
        UPDATE payment_requests 
        SET 
          status = 'rejected',
          rejection_reason = $1,
          approved_by_admin_id = $2,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $3
      `, [cleanReason, adminActorId, paymentId]);

      res.json({
        success: true,
        message: 'Payment request rejected.',
        paymentId
      });
      return;
    }

    // 2. FRAUD / SCAM REJECTION:
    // Only triggered when admin explicitly selects "Fraud / Scam" and confirms.
    
    // Step 1: Update payment request status to rejected with reason "Fraud / Scam"
    await db.query(`
      UPDATE payment_requests 
      SET 
        status = 'rejected',
        rejection_reason = 'Fraud / Scam',
        approved_by_admin_id = $1,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $2
    `, [adminActorId, paymentId]);

    // Step 2: Identify the actual user who submitted that payment
    const targetUserId = payment.user_id;
    const userRes = await db.query(
      'SELECT id, username, email, phone, status, wallet_balance FROM users WHERE id = $1',
      [targetUserId]
    );

    const targetUser = userRes.rowCount && userRes.rowCount > 0 ? userRes.rows[0] : null;

    // Step 3: Suspend that user's account (prevents login, new orders, wallet operations)
    if (targetUser) {
      await db.query(`
        UPDATE users 
        SET 
          status = 'suspended',
          suspension_reason = $1,
          suspended_at = CURRENT_TIMESTAMP,
          suspended_by_admin_id = $2,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $3
      `, [`Fraud / Scam payment submission (Payment #${paymentId})`, adminActorId, targetUserId]);
    }

    // Step 4: Store internal audit record
    const auditDetails = {
      userId: targetUserId,
      username: targetUser?.username || 'Unknown',
      userEmail: targetUser?.email || 'Unknown',
      paymentId: paymentId,
      utrNumber: payment.utr_number,
      amount: payment.amount,
      rejectionReason: 'Fraud / Scam',
      adminId: adminActorId,
      adminEmail: admin.email,
      timestamp: new Date().toISOString(),
      suspensionAction: 'account_suspended',
      notes: `User account suspended and payment #${paymentId} marked as Fraud / Scam by admin ${admin.email || adminActorId}`
    };

    // Store in audit_logs
    try {
      await db.query(`
        INSERT INTO audit_logs (actor_type, actor_id, action, target_type, target_id, details, ip_address)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [
        'admin',
        adminActorId,
        'fraud_payment_rejection_and_suspension',
        'user',
        String(targetUserId),
        JSON.stringify(auditDetails),
        req.ip || null
      ]);
    } catch (auditErr) {
      console.warn('[AUDIT LOG INSERT NOTICE]:', auditErr);
    }

    // Also store in dedicated fraud_rejection_audits table
    try {
      await db.query(`
        INSERT INTO fraud_rejection_audits (user_id, payment_id, rejection_reason, admin_id, admin_email, suspension_action, details)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [
        targetUserId,
        paymentId,
        'Fraud / Scam',
        adminActorId,
        admin.email || null,
        'account_suspended',
        JSON.stringify(auditDetails)
      ]);
    } catch (fraudAuditErr) {
      console.warn('[FRAUD AUDIT DEDICATED TABLE NOTICE]:', fraudAuditErr);
    }

    res.json({
      success: true,
      message: 'Payment rejected as Fraud / Scam. User account has been suspended.',
      paymentId,
      suspendedUserId: targetUserId
    });
  } catch (err: any) {
    console.error('[PAYMENT REJECTION ERROR]:', err);
    res.status(500).json({ success: false, error: 'Failed to reject payment' });
  }
};

walletRouter.post('/admin/:id/reject', requireAdminAuth, walletSensitiveLimiter, handleRejectPayment);
walletRouter.post('/:id/reject', requireAdminAuth, walletSensitiveLimiter, handleRejectPayment);

/**
 * POST /api/admin/wallet/adjust
 * Admin manual wallet balance adjustment (Credit or Debit)
 * Requires explicit reason and logs full audit trail
 */
walletRouter.post(['/admin/adjust', '/adjust'], requireAdminAuth, walletSensitiveLimiter, async (req: Request, res: Response): Promise<void> => {
  const admin = (req as any).admin;
  const { userId, amount, reason } = req.body;

  if (!userId || amount === undefined || !reason) {
    res.status(400).json({ success: false, error: 'User ID, adjustment amount, and reason are required.' });
    return;
  }

  const cleanUserId = parseInt(String(userId), 10);
  const cleanAmount = parseFloat(String(amount));

  if (isNaN(cleanUserId) || !Number.isFinite(cleanAmount) || cleanAmount === 0) {
    res.status(400).json({ success: false, error: 'Invalid adjustment amount.' });
    return;
  }

  const health = getFirestoreHealth();
  if (health.status === 'degraded') {
    const isQuota = (health as any).reason === 'quota_exceeded';
    res.status(503).json({
      success: false,
      error: isQuota
        ? 'Firestore daily free-tier quota exceeded. Quota resets automatically at midnight Pacific Time.'
        : 'Wallet adjustment is temporarily paused for database maintenance. Please try again shortly.'
    });
    return;
  }

  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const userRes = await client.query('SELECT id, username, wallet_balance FROM users WHERE id = $1 FOR UPDATE', [cleanUserId]);
    if (userRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ success: false, error: 'User not found' });
      return;
    }

    const user = userRes.rows[0];
    const balanceBefore = parseFloat(user.wallet_balance);
    if (!Number.isFinite(balanceBefore)) {
      await client.query('ROLLBACK');
      res.status(422).json({ success: false, error: 'Corrupted user wallet balance detected. Please repair user balance before adjusting.' });
      return;
    }
    const balanceAfter = parseFloat((balanceBefore + cleanAmount).toFixed(4));

    if (balanceAfter < 0) {
      await client.query('ROLLBACK');
      res.status(400).json({ success: false, error: `Adjustment would result in negative balance: ₹${balanceAfter.toFixed(2)}` });
      return;
    }

    const adminActorId = Number.isFinite(Number(admin?.id)) ? Number(admin.id) : null;
    const updRes = await client.query('UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [balanceAfter, cleanUserId]);
    if (!updRes.rowCount || updRes.rowCount !== 1) {
      throw new Error('Failed to update user wallet balance');
    }

    try {
      const txRes = await client.query(`
        INSERT INTO wallet_transactions (
          user_id, type, amount, balance_before, balance_after, currency,
          reference_type, reference_id, description, admin_id
        )
        VALUES ($1, 'ADMIN_ADJUSTMENT', $2, $3, $4, 'INR', 'manual_adjustment', $5, $6, $7)
      `, [
        cleanUserId,
        cleanAmount,
        balanceBefore,
        balanceAfter,
        `admin_${adminActorId ?? 'sys'}`,
        `Admin adjustment: ${reason}`,
        adminActorId
      ]);
      if (!txRes.rowCount || txRes.rowCount !== 1) {
        throw new Error('Failed to insert wallet adjustment ledger entry');
      }
    } catch (innerErr: any) {
      const innerMsg = String(innerErr?.message || innerErr || '');
      if (!innerMsg.includes('RESOURCE_EXHAUSTED') && !innerMsg.includes('Quota')) {
        await client.query('UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [balanceBefore, cleanUserId]).catch(() => {});
      }
      throw innerErr;
    }

    await client.query('COMMIT');

    res.json({
      success: true,
      message: `Wallet for ${user.username} adjusted by ₹${cleanAmount > 0 ? '+' : ''}${cleanAmount.toFixed(2)}. New balance: ₹${balanceAfter.toFixed(2)}`,
      userId: cleanUserId,
      newBalance: balanceAfter
    });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    const errMsg = String(err?.message || err || '');
    console.error('[ADMIN WALLET ADJUST ERROR]:', errMsg);
    if (errMsg.includes('RESOURCE_EXHAUSTED') || errMsg.includes('Quota')) {
      res.status(503).json({
        success: false,
        error: 'Firestore daily free-tier quota exceeded. Quota resets automatically at midnight Pacific Time.'
      });
      return;
    }
    res.status(500).json({ success: false, error: 'Failed to adjust wallet: ' + errMsg });
  } finally {
    client.release();
  }
});

/**
 * POST /api/wallet/quick-topup and /api/admin/payments/admin/quick-topup
 * Instant 1-click test balance addition for Owner/Admin
 */
walletRouter.post(['/quick-topup', '/admin/quick-topup'], requireAdminAuth, walletSensitiveLimiter, async (req: Request, res: Response): Promise<void> => {
  const admin = (req as any).admin;
  const { amount = 500, note = 'Admin instant top-up' } = req.body;

  const cleanAmount = parseFloat(String(amount));
  if (!Number.isFinite(cleanAmount) || cleanAmount <= 0) {
    res.status(400).json({ success: false, error: 'Please enter a valid positive amount.' });
    return;
  }

  const health = getFirestoreHealth();
  if (health.status === 'degraded') {
    res.status(503).json({
      success: false,
      error: 'Wallet top-up is temporarily paused for database maintenance. Please try again shortly.'
    });
    return;
  }

  const db = getDbPool();
  if (!db) {
    res.status(503).json({ success: false, error: 'Database service unavailable' });
    return;
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    let userRes = admin.email
      ? await client.query('SELECT id, username, wallet_balance FROM users WHERE LOWER(email) = LOWER($1) FOR UPDATE', [admin.email])
      : { rowCount: 0, rows: [] as any[] };
    if (!userRes.rowCount || userRes.rowCount === 0) {
      userRes = await client.query('SELECT id, username, wallet_balance FROM users WHERE id = $1 FOR UPDATE', [admin.id]);
    }
    if (!userRes.rowCount || userRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ success: false, error: 'User record not found.' });
      return;
    }

    const user = userRes.rows[0];
    const targetUserId = user.id;
    const balanceBefore = parseFloat(user.wallet_balance);
    if (!Number.isFinite(balanceBefore)) {
      await client.query('ROLLBACK');
      res.status(422).json({ success: false, error: 'Corrupted user wallet balance detected. Top-up aborted for safety.' });
      return;
    }
    const balanceAfter = parseFloat((balanceBefore + cleanAmount).toFixed(4));
    const adminActorId = Number.isFinite(Number(admin?.id)) ? Number(admin.id) : null;

    const updRes = await client.query('UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [balanceAfter, targetUserId]);
    if (!updRes.rowCount || updRes.rowCount !== 1) {
      throw new Error('Failed to update wallet balance');
    }

    try {
      const txRes = await client.query(`
        INSERT INTO wallet_transactions (
          user_id, type, amount, balance_before, balance_after, currency,
          reference_type, reference_id, description, admin_id
        )
        VALUES ($1, 'ADMIN_ADJUSTMENT', $2, $3, $4, 'INR', 'manual_adjustment', $5, $6, $7)
      `, [
        targetUserId,
        cleanAmount,
        balanceBefore,
        balanceAfter,
        `admin_${adminActorId ?? 'sys'}`,
        `Quick Top-Up: ${note}`,
        adminActorId
      ]);
      if (!txRes.rowCount || txRes.rowCount !== 1) {
        throw new Error('Failed to record quick top-up transaction');
      }
    } catch (innerErr: any) {
      const innerMsg = String(innerErr?.message || innerErr || '');
      if (!innerMsg.includes('RESOURCE_EXHAUSTED') && !innerMsg.includes('Quota')) {
        await client.query('UPDATE users SET wallet_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [balanceBefore, targetUserId]).catch(() => {});
      }
      throw innerErr;
    }

    await client.query('COMMIT');

    res.json({
      success: true,
      message: `₹${cleanAmount.toFixed(2)} added directly to your wallet! New balance: ₹${balanceAfter.toFixed(2)}`,
      userId: targetUserId,
      newBalance: balanceAfter
    });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    const errMsg = String(err?.message || err || '');
    console.error('[ADMIN QUICK TOPUP ERROR]:', errMsg);
    if (errMsg.includes('RESOURCE_EXHAUSTED') || errMsg.includes('Quota')) {
      res.status(503).json({
        success: false,
        error: 'Firestore daily free-tier quota exceeded. Quota resets automatically at midnight Pacific Time.'
      });
      return;
    }
    res.status(500).json({ success: false, error: 'Failed to add funds: ' + errMsg });
  } finally {
    client.release();
  }
});

