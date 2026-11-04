import React, { useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import { useSociarax } from '../../context/SociaraxContext';
import { getTheme, getButtonRadius } from '../../utils/theme';
import { StatusBadge, PlatformBadge } from '../Badges';
import { 
  Wallet, 
  ShoppingBag, 
  Clock, 
  CheckCircle2, 
  PlusCircle, 
  ArrowUpRight, 
  Sparkles, 
  Zap, 
  Megaphone, 
  LogOut,
  X 
} from 'lucide-react';

interface UserDashboardProps {
  onNavigate: (tab: string) => void;
  onOpenAuthModal: () => void;
}

export const UserDashboard: React.FC<UserDashboardProps> = ({ onNavigate, onOpenAuthModal }) => {
  const { user, logoutUser } = useAuth();
  const { userOrders, formatCurrency, settings, services, maintenanceConfig, loadUserOrders } = useSociarax();

  const theme = getTheme(maintenanceConfig);
  const buttonRadius = getButtonRadius(maintenanceConfig);

  // Initial load orders on dashboard mount (continuous live updates handled centrally by SociaraxContext)
  React.useEffect(() => {
    loadUserOrders();
  }, [loadUserOrders]);

  // Real-time metrics calculated from user's live order data (includes preserved lifetime orders count)
  const totalOrders = userOrders.length + ((user as any)?.archivedOrdersCount || (user as any)?.archived_orders_count || 0);
  const pendingOrders = userOrders.filter(o => o.status === 'pending' || o.status === 'processing' || o.status === 'in_progress').length;
  const completedOrders = userOrders.filter(o => o.status === 'completed').length;
  const recentOrders = userOrders.slice(0, 5);

  // Only display if explicitly enabled by admin in website customizer
  const [isAnnouncementDismissed, setIsAnnouncementDismissed] = useState(false);
  const activeAnnouncement = (!isAnnouncementDismissed && maintenanceConfig.announcementBannerActive && maintenanceConfig.announcementBannerText?.trim()) 
    ? maintenanceConfig.announcementBannerText.trim() 
    : null;

  return (
    <div className="space-y-6">

      {/* Announcement Banner (Only rendered when explicitly enabled by admin) */}
      {activeAnnouncement && (
        <div className={`bg-gradient-to-r ${theme.brandGradient.replace('from-', 'from-slate-900 via-').replace('to-', 'to-slate-900')} border ${theme.cardBorder} rounded-2xl p-4 flex items-center justify-between gap-3 shadow-lg`}>
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <div className={`w-9 h-9 rounded-xl ${theme.badgeBg} border ${theme.badgeBorder} flex items-center justify-center shrink-0 ${theme.badgeText}`}>
              <Megaphone className="w-5 h-5" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-xs sm:text-sm text-slate-200">{activeAnnouncement}</div>
            </div>
          </div>
          <button
            onClick={() => setIsAnnouncementDismissed(true)}
            className="p-1.5 text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer shrink-0"
            aria-label="Dismiss banner"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Hero Welcome / Balance Bar */}
      <div className="relative overflow-hidden rounded-3xl bg-slate-900 border border-slate-800 p-5 sm:p-7 lg:p-8 shadow-2xl">
        <div className={`absolute top-0 right-0 w-96 h-96 ${theme.primaryGlow} rounded-full blur-3xl pointer-events-none`} />

        <div className="relative z-10 flex flex-col xl:flex-row xl:items-center justify-between gap-6">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 mb-3">
              <div className={`inline-flex items-center gap-2 px-3 py-1 rounded-full ${theme.badgeBg} border ${theme.badgeBorder} ${theme.badgeText} text-xs font-medium`}>
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{maintenanceConfig.customBadgeText || 'SociaraX Enterprise SMM Infrastructure'}</span>
              </div>
              {user && (
                <button
                  onClick={logoutUser}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-950/80 hover:bg-rose-500/20 border border-slate-800 hover:border-rose-500/30 text-slate-400 hover:text-rose-400 text-xs font-semibold transition-colors cursor-pointer shrink-0"
                  title="Sign out of account"
                >
                  <LogOut className="w-3 h-3" />
                  <span>Log Out</span>
                </button>
              )}
            </div>
            <h1 className="text-xl sm:text-2xl lg:text-3xl font-extrabold text-white tracking-tight">
              {user ? (
                user.isNewRegistration
                  ? `Welcome to SociaraX, ${user.username}!`
                  : `Welcome back, ${user.username}!`
              ) : (maintenanceConfig.heroHeadline || 'Power Your Social Media Growth')}
            </h1>
            <p className="text-xs sm:text-sm text-slate-400 mt-1 max-w-xl">
              {maintenanceConfig.heroSubtitle || 'High-speed, high-retention social media marketing services with real-time server delivery and 100% transparent pricing.'}
            </p>
          </div>

          {/* Wallet Action Box */}
          <div className="w-full xl:w-auto bg-slate-950/80 border border-slate-800 rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row items-start sm:items-center justify-between sm:justify-start gap-4 shrink-0 shadow-inner">
            <div className="shrink-0">
              <div className="text-xs text-slate-400 font-medium">Available Balance</div>
              <div className="text-2xl sm:text-3xl font-black text-emerald-400 font-mono tracking-tight">
                {user ? formatCurrency(user.walletBalance) : '₹0.00'}
              </div>
            </div>

            <div className="flex items-center gap-2.5 w-full sm:w-auto shrink-0">
              {user ? (
                <>
                  <button
                    onClick={() => onNavigate('wallet')}
                    className="flex-1 sm:flex-none whitespace-nowrap px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs sm:text-sm font-semibold shadow-lg shadow-emerald-600/20 flex items-center justify-center gap-2 transition-all cursor-pointer"
                  >
                    <PlusCircle className="w-4 h-4 shrink-0" />
                    <span>Add Funds</span>
                  </button>
                  <button
                    onClick={() => onNavigate('new_order')}
                    className="flex-1 sm:flex-none whitespace-nowrap px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs sm:text-sm font-semibold shadow-lg shadow-indigo-600/20 flex items-center justify-center gap-2 transition-all cursor-pointer"
                  >
                    <Zap className="w-4 h-4 shrink-0" />
                    <span>New Order</span>
                  </button>
                </>
              ) : (
                <button
                  onClick={onOpenAuthModal}
                  className="w-full px-5 py-2.5 rounded-xl bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-500 text-white text-sm font-semibold shadow-lg shadow-indigo-600/20 flex items-center justify-center gap-2 transition-all cursor-pointer whitespace-nowrap"
                >
                  <span>Sign In / Register</span>
                  <ArrowUpRight className="w-4 h-4 shrink-0" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Metrics Row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 sm:p-5">
          <div className="flex items-center justify-between text-slate-400 mb-2">
            <span className="text-xs font-medium">Wallet Balance</span>
            <Wallet className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="text-xl sm:text-2xl font-bold text-white font-mono">
            {user ? formatCurrency(user.walletBalance) : '₹0.00'}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">Ready for orders</div>
        </div>

        <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 sm:p-5">
          <div className="flex items-center justify-between text-slate-400 mb-2">
            <span className="text-xs font-medium">Total Orders</span>
            <ShoppingBag className="w-4 h-4 text-indigo-400" />
          </div>
          <div className="text-xl sm:text-2xl font-bold text-white font-mono">
            {totalOrders}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">All time orders</div>
        </div>

        <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 sm:p-5">
          <div className="flex items-center justify-between text-slate-400 mb-2">
            <span className="text-xs font-medium">Pending Orders</span>
            <Clock className="w-4 h-4 text-amber-400" />
          </div>
          <div className="text-xl sm:text-2xl font-bold text-amber-400 font-mono">
            {pendingOrders}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">Awaiting fulfillment</div>
        </div>

        <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 sm:p-5">
          <div className="flex items-center justify-between text-slate-400 mb-2">
            <span className="text-xs font-medium">Completed Orders</span>
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="text-xl sm:text-2xl font-bold text-emerald-400 font-mono">
            {completedOrders}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">Fulfilled successfully</div>
        </div>
      </div>

      {/* Quick Order & Recent Orders Split Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Quick Service Highlights */}
        <div className="lg:col-span-1 bg-slate-900/90 border border-slate-800 rounded-2xl p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <Zap className="w-4 h-4 text-amber-400" />
                <span>Featured Services</span>
              </h3>
              <button
                onClick={() => onNavigate('services')}
                className="text-xs text-indigo-400 hover:text-indigo-300 font-medium"
              >
                View All
              </button>
            </div>

            <div className="space-y-3">
              {services.slice(0, 4).map(srv => (
                <div 
                  key={srv.id}
                  onClick={() => onNavigate('new_order')}
                  className="p-3 rounded-xl bg-slate-950/60 border border-slate-800/80 hover:border-indigo-500/40 transition-all cursor-pointer group"
                >
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <PlatformBadge service={srv} />
                    <span className="text-xs font-bold text-emerald-400 font-mono">
                      {formatCurrency(srv.rate)} / 1k
                    </span>
                  </div>
                  <div className="text-xs font-medium text-slate-200 group-hover:text-indigo-300 transition-colors line-clamp-1">
                    {srv.name}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1 flex items-center justify-between">
                    <span>Min: {srv.min != null ? Number(srv.min).toLocaleString() : '-'}</span>
                    <span>{srv.averageTime || 'Instant'}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <button
            onClick={() => onNavigate('new_order')}
            className="w-full mt-4 py-2.5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-300 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
          >
            <span>Launch Order Form</span>
            <ArrowUpRight className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Recent Orders Table */}
        <div className="lg:col-span-2 bg-slate-900/90 border border-slate-800 rounded-2xl p-5">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <ShoppingBag className="w-4 h-4 text-indigo-400" />
              <span>Recent Orders</span>
            </h3>
            <button
              onClick={() => onNavigate('orders')}
              className="text-xs text-indigo-400 hover:text-indigo-300 font-medium"
            >
              View Order History ({userOrders.length})
            </button>
          </div>

          {recentOrders.length === 0 ? (
            <div className="text-center py-12 border border-dashed border-slate-800 rounded-xl bg-slate-950/40">
              <ShoppingBag className="w-10 h-10 text-slate-600 mx-auto mb-3" />
              <p className="text-sm font-medium text-slate-300">No orders placed yet</p>
              <p className="text-xs text-slate-500 mt-1">Select a service and place your first order in seconds.</p>
              <button
                onClick={() => onNavigate('new_order')}
                className="mt-4 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold shadow-md transition-all cursor-pointer"
              >
                Place New Order
              </button>
            </div>
          ) : (
            <div>
              {/* Mobile Recent Orders Cards (< 640px) */}
              <div className="sm:hidden space-y-2.5">
                {recentOrders.map(ord => {
                  const qty = Number(ord.quantity) || 0;
                  const rem = ord.remains != null ? Number(ord.remains) : null;
                  const delivered = ord.status === 'completed' ? qty : (rem != null ? Math.max(0, qty - rem) : 0);

                  return (
                    <div 
                      key={ord.id}
                      onClick={() => onNavigate('orders')}
                      className="p-3 rounded-xl bg-slate-950/70 border border-slate-800/80 hover:border-slate-700 transition-colors cursor-pointer space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-xs font-bold text-white">#{ord.id}</span>
                          <PlatformBadge service={ord} />
                        </div>
                        <StatusBadge status={ord.status} />
                      </div>

                      <div className="text-xs font-semibold text-slate-200 line-clamp-1">
                        {ord.serviceName}
                      </div>

                      <div className="flex items-center justify-between text-[11px] pt-1 border-t border-slate-900 font-mono">
                        <span className="text-slate-400">Qty: {qty.toLocaleString()}</span>
                        {delivered > 0 && (
                          <span className="text-emerald-400 font-semibold">+{delivered.toLocaleString()} sent</span>
                        )}
                        <span className="text-emerald-300 font-bold">{formatCurrency(ord.charge)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Desktop Recent Orders Table (>= 640px) */}
              <div className="hidden sm:block overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 text-slate-400">
                      <th className="pb-3 font-semibold">Order ID</th>
                      <th className="pb-3 font-semibold">Service</th>
                      <th className="pb-3 font-semibold">Quantity</th>
                      <th className="pb-3 font-semibold">Charge</th>
                      <th className="pb-3 font-semibold">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {recentOrders.map(ord => (
                      <tr key={ord.id} className="hover:bg-slate-800/30 transition-colors">
                        <td className="py-3 font-mono text-slate-300">#{ord.id}</td>
                        <td className="py-3 max-w-[200px]">
                          <div className="font-medium text-slate-200 truncate">{ord.serviceName}</div>
                          <div className="text-[11px] text-slate-500 truncate">{ord.link}</div>
                        </td>
                        <td className="py-3 font-mono text-slate-300">{ord.quantity != null ? Number(ord.quantity).toLocaleString() : '-'}</td>
                        <td className="py-3 font-mono font-bold text-emerald-400">{formatCurrency(ord.charge)}</td>
                        <td className="py-3">
                          <StatusBadge status={ord.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

          )}
        </div>
      </div>
    </div>
  );
};
