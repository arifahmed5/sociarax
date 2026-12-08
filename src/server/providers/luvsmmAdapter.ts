import { 
  ProviderAdapter, 
  ProviderBalanceResult, 
  ProviderCreateOrderParams, 
  ProviderCreateOrderResult, 
  ProviderOrderStatusResult, 
  ProviderServiceItem 
} from './types';

export class LuvsmmAdapter implements ProviderAdapter {
  readonly name = 'Luvsmm';
  readonly type = 'luvsmm';

  private async makeRequest(apiUrl: string, apiKey: string, bodyParams: Record<string, any>, timeoutMs: number = 15000): Promise<any> {
    let cleanUrl = apiUrl.trim().replace(/\/+$/, '');
    if (!cleanUrl.toLowerCase().endsWith('/api/v2') && !cleanUrl.toLowerCase().endsWith('/api')) {
      cleanUrl = `${cleanUrl}/api/v2`;
    }

    let cleanKey = String(apiKey || '').replace(/[\r\n\t"']/g, '').replace(/^Bearer\s+/i, '').trim();
    cleanKey = cleanKey.replace(/^(?:api[-_]?key|key)\s*[:=]\s*/i, '');
    const formData = new URLSearchParams();
    formData.append('key', cleanKey);
    for (const [key, value] of Object.entries(bodyParams)) {
      if (value !== undefined && value !== null) {
        formData.append(key, String(value));
      }
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(cleanUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'SociaraX-Server/1.0',
          'Accept': 'application/json',
        },
        body: formData.toString(),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      const responseText = await response.text();
      let data: any;
      try {
        data = JSON.parse(responseText);
      } catch (parseErr) {
        console.error('[LUVSMM ADAPTER] Non-JSON response received from', cleanUrl, `(HTTP ${response.status}):`, responseText.slice(0, 300));
        if (!response.ok) {
          throw new Error(`Provider API returned HTTP ${response.status} from ${cleanUrl}.`);
        }
        throw new Error(`Provider returned non-JSON response from ${cleanUrl}. Please verify endpoint URL.`);
      }

      if (!response.ok && data && !data.error) {
        throw new Error(`Provider API error (HTTP ${response.status}) from ${cleanUrl}`);
      }

      return data;
    } catch (err: any) {
      clearTimeout(timeoutId);
      if (err.name === 'AbortError') {
        throw new Error(`Provider connection timed out after ${Math.round(timeoutMs / 1000)} seconds`);
      }
      throw err;
    }
  }

  async testConnection(apiUrl: string, apiKey: string): Promise<{ success: boolean; message: string; balance?: number; rawBalanceString?: string; currency?: string }> {
    try {
      const balanceRes = await this.getBalance(apiUrl, apiKey);
      if (balanceRes.success) {
        const balDisplay = balanceRes.rawBalanceString || String(balanceRes.balance ?? 0);
        return {
          success: true,
          message: `Connection successful! Provider balance: ${balDisplay} ${balanceRes.currency || 'USD'}`,
          balance: balanceRes.balance,
          rawBalanceString: balanceRes.rawBalanceString,
          currency: balanceRes.currency
        };
      }
      return {
        success: false,
        message: balanceRes.error || 'Connection failed with provider',
      };
    } catch (err: any) {
      return {
        success: false,
        message: `Connection error: ${err.message}`,
      };
    }
  }

  async getBalance(apiUrl: string, apiKey: string): Promise<ProviderBalanceResult> {
    try {
      const data = await this.makeRequest(apiUrl, apiKey, { action: 'balance' });
      if (!data || typeof data !== 'object') {
        return { success: false, error: 'Provider returned an empty or invalid response' };
      }
      if (data.error) {
        return { success: false, error: String(data.error) };
      }
      
      let rawVal = data.balance !== undefined ? data.balance : data.balance_formatted;
      if (rawVal === undefined && data.funds !== undefined) {
        rawVal = data.funds;
      }
      if (rawVal === undefined && Array.isArray(data) && data[0] && data[0].balance !== undefined) {
        rawVal = data[0].balance;
      }
      if (rawVal === undefined || rawVal === null) {
        return { success: false, error: 'Provider response does not contain a balance field' };
      }

      const rawBalStr = String(rawVal).trim();
      const numStr = rawBalStr.replace(/[^0-9.-]/g, '');
      const balance = parseFloat(numStr);

      if (!Number.isFinite(balance) || isNaN(balance) || balance < 0) {
        return { success: false, error: `Invalid balance value returned by provider: "${rawBalStr}"` };
      }

      const currency = (data.currency && typeof data.currency === 'string' && data.currency.trim())
        ? data.currency.trim().toUpperCase()
        : 'USD';

      return {
        success: true,
        balance,
        rawBalanceString: rawBalStr,
        currency,
      };
    } catch (err: any) {
      return { success: false, error: err.message || 'Error fetching balance from provider' };
    }
  }

  async getServices(apiUrl: string, apiKey: string): Promise<{ success: boolean; services: ProviderServiceItem[]; error?: string }> {
    try {
      const data = await this.makeRequest(apiUrl, apiKey, { action: 'services' }, 24000);
      const list = Array.isArray(data) 
        ? data 
        : (data && Array.isArray(data.services) ? data.services : (data && Array.isArray(data.data) ? data.data : null));

      if (list) {
        const services: ProviderServiceItem[] = list
          .filter((item: any) => item && (item.service !== undefined || item.id !== undefined))
          .map((item: any) => ({
            service: item.service !== undefined ? item.service : item.id,
            name: String(item.name || '').trim(),
            type: item.type || 'Default',
            category: String(item.category || 'General Services').trim(),
            rate: parseFloat(String(item.rate || '0').replace(/[^0-9.-]/g, '')) || 0,
            min: parseInt(String(item.min || '10').replace(/[^0-9]/g, ''), 10) || 10,
            max: parseInt(String(item.max || '100000').replace(/[^0-9]/g, ''), 10) || 100000,
            dripfeed: Boolean(item.dripfeed),
            refill: Boolean(item.refill),
            cancel: Boolean(item.cancel),
            description: item.desc || item.description || '',
          }));
        return { success: true, services };
      }
      if (data && data.error) {
        return { success: false, services: [], error: String(data.error) };
      }
      return { success: false, services: [], error: 'Expected array of services from provider API' };
    } catch (err: any) {
      return { success: false, services: [], error: err.message || 'Error fetching services from provider' };
    }
  }

  async createOrder(apiUrl: string, apiKey: string, params: ProviderCreateOrderParams): Promise<ProviderCreateOrderResult> {
    try {
      const postData: Record<string, any> = {
        action: 'add',
        service: params.service,
        link: params.link,
        quantity: params.quantity,
      };

      if (params.runs) postData.runs = params.runs;
      if (params.interval) postData.interval = params.interval;
      if (params.comments) postData.comments = params.comments;

      const data = await this.makeRequest(apiUrl, apiKey, postData);

      if (data && data.order) {
        return {
          success: true,
          orderId: data.order,
          rawResponse: data,
        };
      }

      const errorMessage = data?.error || 'Provider rejected order without specific error';
      return {
        success: false,
        error: errorMessage,
        rawResponse: data,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err.message || 'Failed to communicate with provider API',
      };
    }
  }

  async getOrderStatus(apiUrl: string, apiKey: string, orderId: string | number): Promise<ProviderOrderStatusResult> {
    try {
      const data = await this.makeRequest(apiUrl, apiKey, {
        action: 'status',
        order: orderId,
      });

      if (data && data.status) {
        return {
          success: true,
          orderId,
          status: data.status,
          charge: parseFloat(data.charge || '0'),
          start_count: data.start_count,
          remains: data.remains,
          currency: data.currency,
        };
      }

      return {
        success: false,
        orderId,
        status: 'Unknown',
        error: data?.error || 'Unable to retrieve status',
      };
    } catch (err: any) {
      return {
        success: false,
        orderId,
        status: 'Unknown',
        error: err.message,
      };
    }
  }

  async getMultipleOrderStatus(apiUrl: string, apiKey: string, orderIds: (string | number)[]): Promise<Record<string, ProviderOrderStatusResult>> {
    const results: Record<string, ProviderOrderStatusResult> = {};
    if (orderIds.length === 0) return results;

    try {
      const data = await this.makeRequest(apiUrl, apiKey, {
        action: 'status',
        orders: orderIds.join(','),
      });

      if (data && typeof data === 'object') {
        for (const id of orderIds) {
          const item = data[String(id)];
          if (item && item.status) {
            results[String(id)] = {
              success: true,
              orderId: id,
              status: item.status,
              charge: parseFloat(item.charge || '0'),
              start_count: item.start_count,
              remains: item.remains,
            };
          } else {
            results[String(id)] = {
              success: false,
              orderId: id,
              status: 'Unknown',
              error: item?.error || 'Status not returned',
            };
          }
        }
        return results;
      }
    } catch (err: any) {
      console.warn('[LUVSMM MULTI STATUS ERROR]:', err.message);
    }

    // Fallback to parallel status checks in concurrency chunks of 5 (avoids 60s sequential block)
    const chunkSize = 5;
    for (let i = 0; i < orderIds.length; i += chunkSize) {
      const chunk = orderIds.slice(i, i + chunkSize);
      await Promise.all(
        chunk.map(async (id) => {
          results[String(id)] = await this.getOrderStatus(apiUrl, apiKey, id);
        })
      );
    }
    return results;
  }
}
