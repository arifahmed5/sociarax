import React, { useState, useEffect, useMemo } from 'react';
import { useSociarax } from '../../context/SociaraxContext';
import { useAuth } from '../../context/AuthContext';
import { StatusBadge, PlatformBadge } from '../Badges';
import { 
  ShoppingBag, 
  Search, 
  RefreshCw, 
  ExternalLink, 
  LogIn,
  PlusCircle,
  AlertCircle,
  MessageSquare,
  CheckCircle2,
  X,
  Send,
  LifeBuoy,
  Copy,
  Check,
  Activity,
  TrendingUp,
  Zap
} from 'lucide-react';
import { SociaraxOrder } from '../../types';

// Helper to compute live delivery progress and delivered numbers (Kitna Gaya)
function getOrderDeliveryMetrics(ord: SociaraxOrder) {
  const qty = Number(ord.quantity) || 0;
  const status = (ord.status || '').toLowerCase();
  const start = ord.startCount != null && !isNaN(Number(ord.startCount)) ? Number(ord.startCount) : null;
  const rem = ord.remains != null && !isNaN(Number(ord.remains)) ? Number(ord.remains) : null;

  let delivered = 0;
  let pct = 0;
  let progressText = '';

  if (status === 'completed') {
    delivered = qty;
    pct = 100;
    progressText = `100% Completed (+${qty.toLocaleString()} sent)`;
  } else if (status === 'in_progress' || status === 'processing' || status === 'partial') {
    if (rem != null) {
      delivered = Math.max(0, Math.min(qty, qty - rem));
      pct = qty > 0 ? Math.min(100, Math.max(5, Math.round((delivered / qty) * 100))) : 0;
      progressText = `Delivering: +${delivered.toLocaleString()} / ${qty.toLocaleString()} (${pct}%)`;
    } else {
      delivered = 0;
      pct = status === 'in_progress' ? 45 : 20;
      progressText = status === 'in_progress' ? 'Delivering active...' : 'Queued in delivery network...';
    }
  } else if (status === 'pending') {
    delivered = 0;
    pct = 5;
    progressText = 'Order received & queued';
  } else if (status === 'cancelled' || status === 'failed') {
    delivered = 0;
    pct = 0;
    progressText = 'Order cancelled (refunded)';
  } else if (status === 'refunded') {
    delivered = 0;
    pct = 0;
    progressText = 'Refunded to wallet balance';
  } else {
    delivered = 0;
    pct = 10;
    progressText = 'Processing...';
  }

  const currentCount = start != null ? start + delivered : null;

  return {
    qty,
    start,
    rem,
    delivered,
    pct,
    progressText,
    currentCount,
    isCompleted: status === 'completed',
    isInProgress: status === 'in_progress' || status === 'processing' || status === 'partial',
    isCancelled: status === 'cancelled' || status === 'failed' || status === 'refunded'
  };
}

interface OrdersViewProps {
  onNavigate: (tab: string) => void;
  onOpenAuthModal?: () => void;
  onReorder?: (order: SociaraxOrder) => void;
  onReport?: (order: SociaraxOrder) => void;
}

export const OrdersView: React.FC<OrdersViewProps> = ({ onNavigate, onOpenAuthModal, onReorder, onReport }) => {
  const { userOrders, formatCurrency, isOrdersLoading, loadUserOrders, syncUserOrders, services } = useSociarax();
  const { user, userToken } = useAuth();
  const isAuthenticated = Boolean(userToken || user || localStorage.getItem('sociarax_user_token'));

  const activeServiceIds = useMemo(() => {
    return new Set(services.filter(s => s.status !== 'inactive').map(s => s.id));
  }, [services]);

  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [copiedOrderId, setCopiedOrderId] = useState<number | null>(null);

  const handleCopyLink = (orderId: number, link: string) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        navigator.clipboard.writeText(link);
        setCopiedOrderId(orderId);
        setTimeout(() => setCopiedOrderId(null), 2000);
      }
    } catch {
      // Ignore
    }
  };

  // Report / Complain Modal State
  const [reportingOrder, setReportingOrder] = useState<SociaraxOrder | null>(null);
  const [reportCategory, setReportCategory] = useState<'order' | 'speedup' | 'refill' | 'other'>('order');
  const [reportSubject, setReportSubject] = useState<string>('');
  const [reportMessage, setReportMessage] = useState<string>('');
  const [isSubmittingReport, setIsSubmittingReport] = useState<boolean>(false);
  const [reportError, setReportError] = useState<string>('');
  const [reportSuccessTicketId, setReportSuccessTicketId] = useState<number | null>(null);

  useEffect(() => {
    if (isAuthenticated) {
      loadUserOrders();
    }
  }, [isAuthenticated, loadUserOrders]);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    setSyncNotice(null);
    try {
      const syncRes = await syncUserOrders();
      await loadUserOrders();
      if (syncRes.success) {
        setSyncNotice('Orders updated successfully.');
        setTimeout(() => setSyncNotice(null), 3000);
      }
    } catch {
      await loadUserOrders();
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleOpenReport = (ord: SociaraxOrder) => {
    setReportingOrder(ord);
    setReportCategory('order');
    setReportSubject(`Issue with Order #${ord.id}: ${ord.serviceName}`);
    setReportMessage('');
    setReportError('');
    setReportSuccessTicketId(null);
  };

  const handleCloseReport = () => {
    setReportingOrder(null);
    setReportError('');
    setReportSuccessTicketId(null);
  };

  // Close report modal on Escape key & lock background scrolling
  useEffect(() => {
    if (!reportingOrder) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleCloseReport();
      }
    };

    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = originalOverflow;
    };
  }, [reportingOrder]);

  const handleQuickReason = (cat: 'order' | 'speedup' | 'refill' | 'other', text: string) => {
    setReportCategory(cat);
    setReportMessage(prev => prev ? `${prev}\n${text}` : text);
  };

  const handleSubmitReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reportingOrder || !reportMessage.trim()) return;

    setIsSubmittingReport(true);
    setReportError('');

    try {
      const token = userToken || localStorage.getItem('sociarax_user_token');
      const res = await fetch('/api/tickets', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          subject: reportSubject.trim() || `Complaint: Order #${reportingOrder.id}`,
          category: reportCategory,
          orderId: reportingOrder.id,
          message: reportMessage.trim()
        })
      });

      const data = await res.json();
      if (data.success && data.ticket) {
        setReportSuccessTicketId(data.ticket.id);
      } else {
        setReportError(data.error || 'Failed to submit report ticket.');
      }
    } catch (err: any) {
      setReportError(err.message || 'Failed to submit report ticket.');
    } finally {
      setIsSubmittingReport(false);
    }
  };

  const filteredOrders = useMemo(() => {
    return userOrders.filter(ord => {
      let matchStatus = true;
      const s = (ord.status || '').toLowerCase();
      if (statusFilter === 'pending') {
        matchStatus = s === 'pending';
      } else if (statusFilter === 'processing') {
        matchStatus = s === 'processing' || s === 'in_progress';
      } else if (statusFilter === 'completed') {
        matchStatus = s === 'completed';
      } else if (statusFilter === 'cancelled') {
        matchStatus = s === 'cancelled' || s === 'failed';
      } else if (statusFilter === 'refunded') {
        matchStatus = s === 'refunded';
      }

      const q = searchQuery.toLowerCase().trim();
      const matchSearch = !q ||
        String(ord.id).includes(q) ||
        (ord.serviceName || '').toLowerCase().includes(q) ||
        (ord.link || '').toLowerCase().includes(q);

      return matchStatus && matchSearch;
    });
  }, [userOrders, statusFilter, searchQuery]);

  return (
    <div className="space-y-6 animate-in fade-in duration-300">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white tracking-tight flex items-center gap-2">
            <ShoppingBag className="w-6 h-6 text-indigo-400" />
            <span>Order History</span>
          </h1>
          <p className="text-xs sm:text-sm text-slate-400 mt-0.5">
            Track and monitor the real-time progress of all your social media campaigns.
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            onClick={handleRefresh}
            disabled={isRefreshing}
            className="p-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 transition-colors cursor-pointer"
            title="Refresh Orders"
          >
            <RefreshCw className={`w-4 h-4 ${isRefreshing ? 'animate-spin text-indigo-400' : ''}`} />
          </button>
          <button
            onClick={() => onNavigate('new_order')}
            className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs sm:text-sm font-semibold shadow-lg shadow-indigo-600/30 flex items-center gap-1.5 transition-all cursor-pointer"
          >
            <PlusCircle className="w-4 h-4" />
            <span>New Order</span>
          </button>
        </div>
      </div>

      {!isAuthenticated ? (
        <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-12 text-center shadow-2xl">
          <div className="w-14 h-14 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400 mx-auto mb-4">
            <LogIn className="w-7 h-7" />
          </div>
          <h2 className="text-lg font-bold text-white">Log in to view your orders</h2>
          <p className="text-xs text-slate-400 max-w-md mx-auto mt-1.5 mb-6">
            Please log in or create an account to access your live campaigns, fulfillment metrics, and order history.
          </p>
          {onOpenAuthModal && (
            <button
              onClick={onOpenAuthModal}
              className="px-6 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-semibold text-sm shadow-lg shadow-indigo-600/30 transition-all cursor-pointer"
            >
              Sign In / Register
            </button>
          )}
        </div>
      ) : (
        <>
          {/* Filter Tabs & Search */}
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-1.5 bg-slate-900/80 p-1.5 rounded-2xl border border-slate-800">
              {[
                { id: 'all', label: 'All', count: userOrders.length },
                { id: 'pending', label: 'Pending', count: userOrders.filter(o => o.status === 'pending').length },
                { id: 'processing', label: 'In Progress', count: userOrders.filter(o => o.status === 'processing' || o.status === 'in_progress').length },
                { id: 'completed', label: 'Completed', count: userOrders.filter(o => o.status === 'completed').length },
                { id: 'cancelled', label: 'Cancelled', count: userOrders.filter(o => o.status === 'cancelled' || o.status === 'failed').length },
                { id: 'refunded', label: 'Refunded', count: userOrders.filter(o => o.status === 'refunded').length },
              ].map(tab => (
                <button
                  key={tab.id}
                  onClick={() => setStatusFilter(tab.id)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer flex items-center gap-1.5 ${
                    statusFilter === tab.id
                      ? 'bg-indigo-600 text-white shadow-xs'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${
                    statusFilter === tab.id
                      ? 'bg-indigo-700/80 text-white'
                      : 'bg-slate-800 text-slate-400'
                  }`}>
                    {tab.count}
                  </span>
                </button>
              ))}
            </div>

            <div className="relative w-full md:w-72">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search by Order ID or Link..."
                className="w-full bg-slate-900 border border-slate-700/80 rounded-xl pl-10 pr-4 py-2 text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-indigo-500 transition-all"
              />
            </div>
          </div>

          {/* Refresh Notice */}
          {syncNotice && (
            <div className="bg-emerald-950/80 border border-emerald-500/40 rounded-2xl px-4 py-3 text-xs text-emerald-300 flex items-center justify-between shadow-lg animate-in fade-in duration-200">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>{syncNotice}</span>
              </div>
            </div>
          )}

          {/* Orders Table */}
          <div className="bg-slate-900 border border-slate-800 rounded-3xl overflow-hidden shadow-2xl">
            {isOrdersLoading && userOrders.length === 0 ? (
              <div className="p-12 text-center text-slate-400">
                <div className="w-8 h-8 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin mx-auto mb-3" />
                <p className="text-sm font-medium">Fetching orders from server...</p>
              </div>
            ) : filteredOrders.length === 0 ? (
              <div className="p-12 text-center text-slate-400">
                <ShoppingBag className="w-10 h-10 text-slate-600 mx-auto mb-3" />
                <p className="text-base font-semibold text-slate-300">No orders found</p>
                <p className="text-xs text-slate-500 mt-1">
                  {statusFilter !== 'all' ? `No orders in "${statusFilter}" status.` : 'You haven\'t placed any orders yet.'}
                </p>
                <button
                  onClick={() => onNavigate('new_order')}
                  className="mt-4 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold shadow-md transition-all cursor-pointer"
                >
                  Place Your First Order
                </button>
              </div>
            ) : (
              <div>
                {/* Mobile View: High-Fidelity Mobile Cards (< 768px) */}
                <div className="md:hidden divide-y divide-slate-800/80 p-3 sm:p-4 space-y-3.5">
                  {filteredOrders.map(ord => {
                    const metrics = getOrderDeliveryMetrics(ord);
                    return (
                      <div 
                        key={ord.id} 
                        className="bg-slate-950/80 border border-slate-800/90 rounded-2xl p-4 space-y-3 shadow-md hover:border-slate-700 transition-colors"
                      >
                        {/* Card Header: Order ID, Platform, Date & Status */}
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-bold text-sm text-white">#{ord.id}</span>
                            <PlatformBadge service={ord} />
                          </div>
                          <StatusBadge status={ord.status} />
                        </div>

                        {/* Service Title */}
                        <div>
                          <div className="text-xs sm:text-sm font-bold text-slate-100 line-clamp-2 leading-snug">
                            {ord.serviceName}
                          </div>
                          {ord.category && (
                            <div className="text-[11px] text-slate-400 mt-0.5 truncate">
                              {ord.category}
                            </div>
                          )}
                        </div>

                        {/* Target Link with Copy & Open */}
                        {ord.link ? (
                          <div className="flex items-center justify-between gap-2 p-2 rounded-xl bg-slate-900 border border-slate-800/80 text-[11px]">
                            <span className="truncate text-indigo-300 font-mono flex-1">
                              {ord.link}
                            </span>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                onClick={() => handleCopyLink(ord.id, ord.link)}
                                className="p-1 text-slate-400 hover:text-white rounded-md transition-colors"
                                title="Copy link"
                              >
                                {copiedOrderId === ord.id ? (
                                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                                ) : (
                                  <Copy className="w-3.5 h-3.5" />
                                )}
                              </button>
                              <a
                                href={ord.link.startsWith('http') ? ord.link : `https://${ord.link}`}
                                target="_blank"
                                rel="noreferrer noopener"
                                className="p-1 text-slate-400 hover:text-white rounded-md transition-colors"
                                title="Open link in new tab"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                              </a>
                            </div>
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-500 italic block">No link provided</span>
                        )}

                        {/* Kitna Gaya & Delivery Tracker Box (API Real-Time Count) */}
                        <div className="bg-slate-900/90 border border-slate-800 rounded-xl p-3 space-y-2.5">
                          {/* 3 Key Stats Grid */}
                          <div className="grid grid-cols-3 gap-2 text-center">
                            <div className="p-1.5 rounded-lg bg-slate-950/60 border border-slate-800/60">
                              <span className="block text-[10px] text-slate-400 uppercase tracking-wider">Quantity</span>
                              <span className="font-mono font-bold text-xs sm:text-sm text-slate-200">
                                {metrics.qty.toLocaleString()}
                              </span>
                            </div>

                            <div className="p-1.5 rounded-lg bg-emerald-950/30 border border-emerald-500/20">
                              <span className="block text-[10px] text-emerald-400 uppercase tracking-wider font-semibold">Kitna Gaya</span>
                              <span className="font-mono font-bold text-xs sm:text-sm text-emerald-400 flex items-center justify-center gap-0.5">
                                <TrendingUp className="w-3 h-3 text-emerald-400" />
                                +{metrics.delivered.toLocaleString()}
                              </span>
                            </div>

                            <div className="p-1.5 rounded-lg bg-slate-950/60 border border-slate-800/60">
                              <span className="block text-[10px] text-slate-400 uppercase tracking-wider">Charge</span>
                              <span className="font-mono font-bold text-xs sm:text-sm text-emerald-300">
                                {formatCurrency(ord.charge)}
                              </span>
                            </div>
                          </div>

                          {/* Live Progress Bar with % */}
                          <div className="space-y-1">
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="text-slate-300 font-medium flex items-center gap-1.5">
                                <Activity className="w-3 h-3 text-indigo-400" />
                                <span>{metrics.progressText}</span>
                              </span>
                              <span className="font-mono font-bold text-emerald-400">{metrics.pct}%</span>
                            </div>
                            <div className="w-full bg-slate-950 rounded-full h-2 overflow-hidden border border-slate-800">
                              <div
                                className={`h-full rounded-full transition-all duration-500 ${
                                  metrics.isCompleted 
                                    ? 'bg-gradient-to-r from-emerald-500 to-teal-400' 
                                    : metrics.isCancelled 
                                    ? 'bg-rose-500/80' 
                                    : 'bg-gradient-to-r from-indigo-500 via-sky-400 to-emerald-400'
                                }`}
                                style={{ width: `${Math.max(4, metrics.pct)}%` }}
                              />
                            </div>
                          </div>

                          {/* Start Count vs Remaining Count Details */}
                          {(metrics.start != null || metrics.rem != null) && (
                            <div className="pt-1.5 border-t border-slate-800/70 flex items-center justify-between text-[11px] text-slate-400">
                              <div>
                                <span>Start Count: </span>
                                <strong className="text-slate-200 font-mono">
                                  {metrics.start != null ? metrics.start.toLocaleString() : 'Syncing...'}
                                </strong>
                              </div>
                              <div>
                                <span>Remains: </span>
                                <strong className="text-slate-200 font-mono">
                                  {metrics.rem != null ? metrics.rem.toLocaleString() : '0'}
                                </strong>
                              </div>
                            </div>
                          )}

                          {metrics.start != null && (
                            <div className="text-[10px] text-slate-400 text-center font-mono bg-slate-950/40 py-1 rounded-md">
                              Total Count: <strong className="text-indigo-300">{metrics.start.toLocaleString()}</strong> ➔ Current Estimate: <strong className="text-emerald-400">~{metrics.currentCount?.toLocaleString()}</strong>
                            </div>
                          )}
                        </div>

                        {/* Date and Mobile Action Buttons */}
                        <div className="flex items-center justify-between pt-1">
                          <span className="text-[11px] text-slate-500 font-mono">
                            {new Date(ord.createdAt).toLocaleDateString('en-IN', {
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit'
                            })}
                          </span>

                          <div className="flex items-center gap-2">
                            {(!ord.serviceId || activeServiceIds.has(ord.serviceId)) ? (
                              <button
                                onClick={() => onReorder ? onReorder(ord) : onNavigate('new_order')}
                                className="px-3 py-1.5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-300 border border-indigo-500/30 text-xs font-semibold transition-colors cursor-pointer flex items-center gap-1"
                              >
                                <Zap className="w-3 h-3" />
                                <span>Reorder</span>
                              </button>
                            ) : (
                              <span className="px-2.5 py-1 rounded-lg bg-slate-800/80 text-slate-500 border border-slate-700/50 text-[11px] font-medium select-none cursor-not-allowed">
                                Discontinued
                              </span>
                            )}
                            <button
                              onClick={() => handleOpenReport(ord)}
                              className="px-3 py-1.5 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/30 text-xs font-semibold transition-colors cursor-pointer flex items-center gap-1"
                            >
                              <AlertCircle className="w-3 h-3" />
                              <span>Report</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Desktop View: Wide Comprehensive Table (>= 768px) */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left text-xs sm:text-sm">
                    <thead className="bg-slate-950 text-slate-400 uppercase text-[11px] font-semibold tracking-wider border-b border-slate-800">
                      <tr>
                        <th className="py-3.5 px-4">Order ID</th>
                        <th className="py-3.5 px-4">Date</th>
                        <th className="py-3.5 px-4">Service & Target Link</th>
                        <th className="py-3.5 px-4">Quantity & Charge</th>
                        <th className="py-3.5 px-4 min-w-[200px]">Kitna Gaya & Delivery Tracker</th>
                        <th className="py-3.5 px-4">Status</th>
                        <th className="py-3.5 px-4 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {filteredOrders.map(ord => {
                        const metrics = getOrderDeliveryMetrics(ord);
                        return (
                          <tr key={ord.id} className="hover:bg-slate-800/40 transition-colors">
                            <td className="py-3.5 px-4 font-mono font-bold text-slate-300">
                              #{ord.id}
                            </td>
                            <td className="py-3.5 px-4 text-slate-400 text-xs whitespace-nowrap">
                              {new Date(ord.createdAt).toLocaleDateString('en-IN', {
                                month: 'short',
                                day: 'numeric',
                                hour: '2-digit',
                                minute: '2-digit'
                              })}
                            </td>
                            <td className="py-3.5 px-4 max-w-xs">
                              <div className="flex items-center gap-2 mb-1">
                                <PlatformBadge service={ord} />
                              </div>
                              <div className="font-semibold text-slate-200 truncate">{ord.serviceName}</div>
                              {ord.link ? (
                                <div className="flex items-center gap-1.5 mt-0.5">
                                  <a
                                    href={ord.link.startsWith('http') ? ord.link : `https://${ord.link}`}
                                    target="_blank"
                                    rel="noreferrer noopener"
                                    className="inline-flex items-center gap-1 text-[11px] text-indigo-400 hover:text-indigo-300 truncate max-w-[200px]"
                                  >
                                    <span className="truncate">{ord.link}</span>
                                    <ExternalLink className="w-3 h-3 shrink-0" />
                                  </a>
                                  <button
                                    onClick={() => handleCopyLink(ord.id, ord.link)}
                                    className="text-slate-500 hover:text-slate-300 p-0.5 cursor-pointer"
                                    title="Copy link"
                                  >
                                    {copiedOrderId === ord.id ? (
                                      <Check className="w-3 h-3 text-emerald-400" />
                                    ) : (
                                      <Copy className="w-3 h-3" />
                                    )}
                                  </button>
                                </div>
                              ) : (
                                <span className="text-[11px] text-slate-500 italic block mt-0.5">No link provided</span>
                              )}
                            </td>
                            <td className="py-3.5 px-4 font-mono">
                              <div className="text-slate-200 font-bold">
                                {metrics.qty.toLocaleString()} units
                              </div>
                              <div className="text-emerald-400 font-semibold text-xs mt-0.5">
                                {formatCurrency(ord.charge)}
                              </div>
                            </td>
                            <td className="py-3.5 px-4">
                              <div className="space-y-1">
                                <div className="flex items-center justify-between text-xs font-semibold">
                                  <span className="text-emerald-400 flex items-center gap-1">
                                    <TrendingUp className="w-3.5 h-3.5 text-emerald-400" />
                                    <span>+{metrics.delivered.toLocaleString()} delivered</span>
                                  </span>
                                  <span className="font-mono text-slate-300 text-[11px]">{metrics.pct}%</span>
                                </div>
                                <div className="w-full bg-slate-950 rounded-full h-2 overflow-hidden border border-slate-800">
                                  <div
                                    className={`h-full rounded-full transition-all duration-500 ${
                                      metrics.isCompleted 
                                        ? 'bg-gradient-to-r from-emerald-500 to-teal-400' 
                                        : metrics.isCancelled 
                                        ? 'bg-rose-500/80' 
                                        : 'bg-gradient-to-r from-indigo-500 via-sky-400 to-emerald-400'
                                    }`}
                                    style={{ width: `${Math.max(4, metrics.pct)}%` }}
                                  />
                                </div>
                                <div className="flex items-center justify-between text-[10px] text-slate-400 font-mono">
                                  <span>Start: {metrics.start != null ? metrics.start.toLocaleString() : '-'}</span>
                                  <span>Remains: {metrics.rem != null ? metrics.rem.toLocaleString() : '0'}</span>
                                </div>
                              </div>
                            </td>
                            <td className="py-3.5 px-4">
                              <StatusBadge status={ord.status} />
                            </td>
                            <td className="py-3.5 px-4 text-right">
                              <div className="flex items-center justify-end gap-1.5">
                                {(!ord.serviceId || activeServiceIds.has(ord.serviceId)) ? (
                                  <button
                                    onClick={() => onReorder ? onReorder(ord) : onNavigate('new_order')}
                                    className="px-2.5 py-1 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-300 border border-indigo-500/30 text-xs font-semibold transition-colors cursor-pointer"
                                    title="Reorder this service"
                                  >
                                    Reorder
                                  </button>
                                ) : (
                                  <span
                                    className="px-2.5 py-1 rounded-lg bg-slate-800/80 text-slate-500 border border-slate-700/50 text-[11px] font-medium inline-block select-none cursor-not-allowed"
                                    title="This service is currently discontinued and cannot be reordered"
                                  >
                                    Discontinued
                                  </span>
                                )}
                                <button
                                  onClick={() => handleOpenReport(ord)}
                                  className="px-2.5 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/30 text-xs font-semibold transition-colors cursor-pointer flex items-center gap-1"
                                  title="Report issue or complain about this order"
                                >
                                  <AlertCircle className="w-3 h-3" />
                                  <span>Report</span>
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

          </div>
        </>
      )}

      {/* Report / Complain Modal */}
      {reportingOrder && (
        <div 
          className="fixed inset-0 z-[100] bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-3 sm:p-4 overflow-y-auto animate-in fade-in duration-200"
          onClick={(e) => {
            if (e.target === e.currentTarget) handleCloseReport();
          }}
          role="dialog"
          aria-modal="true"
        >
          <div 
            className="bg-slate-900 border border-slate-800 rounded-3xl max-w-lg w-full p-5 sm:p-6 shadow-2xl space-y-4 relative my-auto max-h-[94dvh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={handleCloseReport}
              className="absolute top-4 right-4 sm:top-5 sm:right-5 w-9 h-9 flex items-center justify-center rounded-xl text-slate-300 hover:text-white bg-slate-800 hover:bg-rose-600/30 hover:text-rose-400 border border-slate-700 hover:border-rose-500/40 transition-all cursor-pointer shadow-sm active:scale-95"
              title="Close (Esc)"
              aria-label="Close report modal"
            >
              <X className="w-5 h-5" />
            </button>

            <div>
              <div className="flex items-center gap-2 text-rose-400 font-bold text-lg mb-1">
                <AlertCircle className="w-5 h-5" />
                <span>Report Order #{reportingOrder.id}</span>
              </div>
              <p className="text-xs text-slate-400">
                Submit an urgent complaint or request to the 24/7 SociaraX support team.
              </p>
            </div>

            {/* Order snapshot summary */}
            <div className="bg-slate-950/80 border border-slate-800/80 rounded-2xl p-3.5 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <PlatformBadge service={reportingOrder} />
                  <span className="font-semibold text-white truncate max-w-[220px]">
                    {reportingOrder.serviceName}
                  </span>
                </div>
                <StatusBadge status={reportingOrder.status} />
              </div>
              <div className="text-slate-400 truncate flex items-center justify-between">
                <span className="truncate max-w-[280px]">Link: {reportingOrder.link}</span>
                <span className="text-slate-300 font-mono font-medium">Qty: {reportingOrder.quantity != null ? Number(reportingOrder.quantity).toLocaleString() : '-'}</span>
              </div>
            </div>

            {reportSuccessTicketId ? (
              <div className="bg-emerald-950/40 border border-emerald-500/30 rounded-2xl p-5 text-center space-y-3">
                <div className="w-12 h-12 rounded-full bg-emerald-500/20 text-emerald-400 flex items-center justify-center mx-auto">
                  <CheckCircle2 className="w-6 h-6" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-white">Complaint Submitted Successfully!</h4>
                  <p className="text-xs text-slate-300 mt-1">
                    Support Ticket <strong>#{reportSuccessTicketId}</strong> has been created. Our team will review this order promptly.
                  </p>
                </div>
                <div className="flex items-center justify-center gap-3 pt-2">
                  <button
                    onClick={() => {
                      handleCloseReport();
                      onNavigate('support');
                    }}
                    className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold shadow-md cursor-pointer flex items-center gap-1.5"
                  >
                    <LifeBuoy className="w-3.5 h-3.5" />
                    <span>View in Support Desk</span>
                  </button>
                  <button
                    onClick={handleCloseReport}
                    className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer"
                  >
                    Close
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleSubmitReport} className="space-y-4">
                {reportError && (
                  <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{reportError}</span>
                  </div>
                )}

                {/* Quick reason pills */}
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Quick Complaint Type:
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleQuickReason('speedup', 'Order is running slower than estimated. Please speed it up.')}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer transition-colors border ${
                        reportCategory === 'speedup'
                          ? 'bg-indigo-600 text-white border-indigo-500'
                          : 'bg-slate-950 text-slate-400 border-slate-800 hover:border-slate-700'
                      }`}
                    >
                      ⚡ Speed Up
                    </button>
                    <button
                      type="button"
                      onClick={() => handleQuickReason('refill', 'Follower/subscriber count dropped. Requesting non-drop refill under guarantee.')}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer transition-colors border ${
                        reportCategory === 'refill'
                          ? 'bg-indigo-600 text-white border-indigo-500'
                          : 'bg-slate-950 text-slate-400 border-slate-800 hover:border-slate-700'
                      }`}
                    >
                      🔄 Request Refill
                    </button>
                    <button
                      type="button"
                      onClick={() => handleQuickReason('order', 'Order has not started yet after expected start time.')}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer transition-colors border ${
                        reportCategory === 'order'
                          ? 'bg-indigo-600 text-white border-indigo-500'
                          : 'bg-slate-950 text-slate-400 border-slate-800 hover:border-slate-700'
                      }`}
                    >
                      ⏳ Not Started
                    </button>
                    <button
                      type="button"
                      onClick={() => handleQuickReason('other', 'Issue with fulfillment or link error.')}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer transition-colors border ${
                        reportCategory === 'other'
                          ? 'bg-indigo-600 text-white border-indigo-500'
                          : 'bg-slate-950 text-slate-400 border-slate-800 hover:border-slate-700'
                      }`}
                    >
                      ❓ Other Issue
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Subject:
                  </label>
                  <input
                    type="text"
                    value={reportSubject}
                    onChange={(e) => setReportSubject(e.target.value)}
                    required
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-indigo-500 transition-all"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Detailed Explanation:
                  </label>
                  <textarea
                    rows={3}
                    value={reportMessage}
                    onChange={(e) => setReportMessage(e.target.value)}
                    required
                    placeholder="Describe what happened so support can immediately resolve it..."
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-indigo-500 transition-all resize-none"
                  />
                </div>

                <div className="flex items-center justify-end gap-3 pt-2">
                  <button
                    type="button"
                    onClick={handleCloseReport}
                    className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmittingReport || !reportMessage.trim()}
                    className="px-5 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white text-xs font-semibold shadow-lg shadow-rose-600/30 flex items-center gap-1.5 cursor-pointer transition-all"
                  >
                    {isSubmittingReport ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>Submitting...</span>
                      </>
                    ) : (
                      <>
                        <Send className="w-3.5 h-3.5" />
                        <span>Submit Report</span>
                      </>
                    )}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
