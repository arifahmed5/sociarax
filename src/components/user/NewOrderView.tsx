import React, { useState, useEffect, useMemo } from 'react';
import { useAuth } from '../../context/AuthContext';
import { useSociarax } from '../../context/SociaraxContext';
import { PlatformBadge, resolvePlatform } from '../Badges';
import { 
  Zap, 
  Link as LinkIcon, 
  Hash, 
  Wallet, 
  AlertCircle, 
  CheckCircle2, 
  Clock, 
  Info, 
  ArrowRight,
  Sparkles,
  ShieldCheck,
  RotateCcw,
  Search,
  TrendingDown
} from 'lucide-react';
import { ReorderParams, ReorderData, isCustomCommentsService } from '../../types';

interface NewOrderViewProps {
  onNavigate: (tab: string) => void;
  onOpenAuthModal: () => void;
  preselectedServiceId?: number | null;
  reorderData?: ReorderData | ReorderParams | null;
  onClearReorderData?: () => void;
}

export const NewOrderView: React.FC<NewOrderViewProps> = ({ 
  onNavigate, 
  onOpenAuthModal, 
  preselectedServiceId,
  reorderData,
  onClearReorderData
}) => {
  const { user } = useAuth();
  const { services, placeOrder, formatCurrency } = useSociarax();

  // Filters
  const [selectedPlatform, setSelectedPlatform] = useState<string>('all');
  const [selectedCategory, setSelectedCategory] = useState<string>('');
  const [selectedServiceId, setSelectedServiceId] = useState<number | ''>('');
  
  // Service assistant & fast filtering
  const [serviceFilterMode, setServiceFilterMode] = useState<'all' | 'cheapest' | 'refill' | 'instant'>('all');
  const [serviceSearch, setServiceSearch] = useState<string>('');
  const [reorderDiscontinuedNotice, setReorderDiscontinuedNotice] = useState<string | null>(null);

  const [link, setLink] = useState('');
  const [quantity, setQuantity] = useState<number | ''>('');
  const [customComments, setCustomComments] = useState('');
  
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [successOrder, setSuccessOrder] = useState<any | null>(null);

  // Reset in-category search and mode on category change
  useEffect(() => {
    setServiceSearch('');
    setServiceFilterMode('all');
  }, [selectedCategory, selectedPlatform]);

  // Robust platform matching engine using the canonical resolvePlatform resolver
  const isServiceMatchingPlatform = (s: any, plat: string) => {
    if (!plat || plat === 'all') return true;
    const target = plat.trim().toLowerCase();
    const resolved = resolvePlatform(s);
    return resolved === target;
  };

  // 1. Services strictly matching the selected platform
  const platformFilteredServices = useMemo(() => {
    if (selectedPlatform === 'all') return services;
    return services.filter(s => isServiceMatchingPlatform(s, selectedPlatform));
  }, [services, selectedPlatform]);

  // 2. Available unique categories strictly matching the selected platform
  const availableCategories = useMemo(() => {
    return Array.from(new Set(platformFilteredServices.map(s => s.category))).filter(Boolean);
  }, [platformFilteredServices]);

  // 3. Set default category when availableCategories change
  useEffect(() => {
    if (availableCategories.length > 0) {
      if (!selectedCategory || !availableCategories.includes(selectedCategory)) {
        setSelectedCategory(availableCategories[0]);
      }
    } else {
      setSelectedCategory('');
    }
  }, [availableCategories, selectedCategory]);

  // 4. Available services filtered by category and selected platform
  const availableServices = useMemo(() => {
    if (!selectedCategory) return platformFilteredServices;
    return platformFilteredServices.filter(s => s.category === selectedCategory);
  }, [platformFilteredServices, selectedCategory]);

  // 4b. Real-time helper filters for services within the selected category
  const displayServices = useMemo(() => {
    let list = [...availableServices];

    // Filter by mode
    if (serviceFilterMode === 'refill') {
      list = list.filter(s => 
        s.name.toLowerCase().includes('refill') || 
        s.name.toLowerCase().includes('guaranteed') || 
        s.name.toLowerCase().includes('non-drop') ||
        (s as any).refill === true
      );
    } else if (serviceFilterMode === 'instant') {
      list = list.filter(s => 
        s.name.toLowerCase().includes('instant') || 
        s.name.toLowerCase().includes('fast') || 
        s.name.toLowerCase().includes('speed')
      );
    }

    // In-category search keyword
    if (serviceSearch.trim()) {
      const q = serviceSearch.trim().toLowerCase();
      list = list.filter(s => 
        s.name.toLowerCase().includes(q) || 
        String(s.id).includes(q) ||
        (s.description && s.description.toLowerCase().includes(q))
      );
    }

    // Sort by cheapest if requested (कम पैसे वाला)
    if (serviceFilterMode === 'cheapest') {
      list.sort((a, b) => Number(a.rate) - Number(b.rate));
    }

    return list;
  }, [availableServices, serviceFilterMode, serviceSearch]);

  // Cheapest service in currently selected category (कम पैसे वाला)
  const cheapestServiceInCategory = useMemo(() => {
    if (!availableServices || availableServices.length === 0) return null;
    return [...availableServices].reduce((min, s) => Number(s.rate) < Number(min.rate) ? s : min, availableServices[0]);
  }, [availableServices]);

  // 5. Pre-fill from reorderData or preselectedServiceId
  useEffect(() => {
    if (reorderData) {
      if (reorderData.link) {
        setLink(reorderData.link);
      }
      if (reorderData.quantity) {
        setQuantity(reorderData.quantity);
      }
      if (reorderData.serviceId) {
        const match = services.find(s => s.id === reorderData.serviceId);
        if (match && match.status !== 'inactive') {
          setSelectedPlatform(match.platform || 'all');
          setSelectedCategory(match.category);
          setSelectedServiceId(match.id);
          setReorderDiscontinuedNotice(null);
          return;
        } else {
          setReorderDiscontinuedNotice('The service from your previous order is currently unavailable or has been discontinued by the provider. We have selected the best active service for you.');
        }
      }
      if (reorderData.category) {
        setSelectedCategory(reorderData.category);
      }
      if (reorderData.platform) {
        setSelectedPlatform(reorderData.platform);
      }
      return;
    }

    if (preselectedServiceId) {
      const match = services.find(s => s.id === preselectedServiceId);
      if (match && match.status !== 'inactive') {
        setSelectedPlatform(match.platform || 'all');
        setSelectedCategory(match.category);
        setSelectedServiceId(match.id);
        return;
      }
    }
    if (displayServices.length > 0) {
      setSelectedServiceId(prev => {
        if (!prev || !displayServices.some(s => s.id === prev)) {
          return displayServices[0].id;
        }
        return prev;
      });
    } else {
      setSelectedServiceId('');
    }
  }, [reorderData, preselectedServiceId, displayServices, services]);

  // Selected Service Object
  const selectedService = useMemo(() => {
    return services.find(s => s.id === Number(selectedServiceId)) || null;
  }, [services, selectedServiceId]);

  // Dynamic Custom Comments Detection (using LuvSMM provider metadata & service attributes)
  const isCustomComments = useMemo(() => {
    return isCustomCommentsService(selectedService);
  }, [selectedService]);

  const handleCommentsChange = (text: string) => {
    setCustomComments(text);
    const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    setQuantity(lines.length > 0 ? lines.length : '');
    if (errorMessage && (errorMessage.includes('quantity') || errorMessage.includes('comment') || errorMessage.includes('Minimum') || errorMessage.includes('Maximum'))) {
      setErrorMessage('');
    }
  };

  useEffect(() => {
    if (isCustomComments) {
      const lines = customComments.split('\n').map(l => l.trim()).filter(l => l.length > 0);
      setQuantity(lines.length > 0 ? lines.length : '');
    }
  }, [isCustomComments, selectedServiceId]);

  // Real-time Custom Comments minimum/maximum validation against actual service metadata
  const commentsValidation = useMemo(() => {
    if (!isCustomComments || !selectedService) return null;
    const count = typeof quantity === 'number' ? quantity : 0;
    if (count === 0 && !customComments.trim()) {
      return null;
    }
    const min = Number(selectedService.min) || 0;
    const max = Number(selectedService.max) || 0;
    if (count < min) {
      return {
        isValid: false,
        error: `Minimum quantity for this service is ${min.toLocaleString()}. You have entered ${count} comment(s).`,
        type: 'below_min' as const
      };
    }
    if (count > max) {
      return {
        isValid: false,
        error: `Maximum quantity for this service is ${max.toLocaleString()}. You have entered ${count} comment(s).`,
        type: 'above_max' as const
      };
    }
    return {
      isValid: true,
      error: null,
      type: 'valid' as const
    };
  }, [isCustomComments, selectedService, quantity, customComments]);

  // Live Price / Charge Calculation
  const calculatedCharge = useMemo(() => {
    if (!selectedService || !quantity || Number(quantity) <= 0) return 0;
    const qty = Number(quantity);
    return (qty / 1000) * selectedService.rate;
  }, [selectedService, quantity]);

  const isBalanceSufficient = useMemo(() => {
    if (!user) return true;
    return user.walletBalance >= calculatedCharge;
  }, [user, calculatedCharge]);

  const handleSubmitOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage('');
    setSuccessOrder(null);

    if (!user) {
      onOpenAuthModal();
      return;
    }

    if (!selectedServiceId || !link || !quantity) {
      if (isCustomComments && (!customComments || !customComments.trim())) {
        setErrorMessage('Please enter your custom comments (one comment per line).');
        return;
      }
      setErrorMessage('Please fill in all order fields.');
      return;
    }

    const qty = Number(quantity);
    if (!selectedService || selectedService.status === 'inactive') {
      setErrorMessage('Selected service is discontinued or unavailable. Please choose an active service.');
      return;
    }

    if (isCustomComments) {
      const commentLines = customComments.split('\n').map(l => l.trim()).filter(l => l.length > 0);
      if (commentLines.length === 0) {
        setErrorMessage('Please enter your custom comments (one comment per line).');
        return;
      }
      const min = Number(selectedService.min) || 0;
      const max = Number(selectedService.max) || 0;
      if (commentLines.length < min) {
        setErrorMessage(`Minimum quantity for this service is ${min.toLocaleString()}. You have entered ${commentLines.length} comment(s).`);
        return;
      }
      if (commentLines.length > max) {
        setErrorMessage(`Maximum quantity for this service is ${max.toLocaleString()}. You have entered ${commentLines.length} comment(s).`);
        return;
      }
    } else {
      const min = Number(selectedService.min) || 0;
      const max = Number(selectedService.max) || 0;
      if (qty < min) {
        setErrorMessage(`Minimum quantity for this service is ${min.toLocaleString()}.`);
        return;
      }
      if (qty > max) {
        setErrorMessage(`Maximum quantity for this service is ${max.toLocaleString()}.`);
        return;
      }
    }

    if (link.trim().length < 3) {
      setErrorMessage('Please enter a valid link or target URL.');
      return;
    }

    if (!isBalanceSufficient) {
      setErrorMessage(`Insufficient wallet balance. Required: ${formatCurrency(calculatedCharge)}, Available: ${formatCurrency(user.walletBalance)}.`);
      return;
    }

    setIsSubmitting(true);
    const res = await placeOrder(
      Number(selectedServiceId),
      link.trim(),
      qty,
      isCustomComments ? customComments.trim() : undefined
    );
    setIsSubmitting(false);

    if (res.success && res.order) {
      setSuccessOrder(res.order);
      setLink('');
      setQuantity('');
      setCustomComments('');
    } else {
      setErrorMessage(res.error || 'Failed to place order. Please try again.');
    }
  };

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white tracking-tight flex items-center gap-2">
            <Zap className="w-6 h-6 text-indigo-400" />
            <span>Place New Order</span>
          </h1>
          <p className="text-xs sm:text-sm text-slate-400 mt-0.5">
            Select your platform, service, enter your target link and quantity.
          </p>
        </div>

        {user && (
          <div className="flex items-center gap-3 bg-slate-900 border border-slate-800 px-4 py-2 rounded-2xl shrink-0">
            <Wallet className="w-4 h-4 text-emerald-400" />
            <div>
              <div className="text-[11px] text-slate-400">Your Balance</div>
              <div className="text-sm font-bold text-emerald-400 font-mono">
                {formatCurrency(user.walletBalance)}
              </div>
            </div>
            <button
              onClick={() => onNavigate('wallet')}
              className="ml-2 px-2.5 py-1 text-xs font-semibold bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/40 rounded-lg transition-colors cursor-pointer"
            >
              + Add
            </button>
          </div>
        )}
      </div>

      {/* Success Notification Card */}
      {successOrder && (
        <div className="bg-emerald-950/60 border border-emerald-500/40 rounded-2xl p-5 text-emerald-200 shadow-xl">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-emerald-500/20 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-base font-bold text-white">
                  Order #{successOrder.id} Placed Successfully!
                </h3>
                <div className="flex flex-wrap items-center gap-2 mt-1">
                  <span className="text-xs text-emerald-300/90">
                    {successOrder.serviceName} • {successOrder.quantity != null ? Number(successOrder.quantity).toLocaleString() : 0} units • {formatCurrency(successOrder.charge)}
                  </span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/40">
                    Status: {successOrder.status === 'pending' ? 'API Pending (Queued)' : successOrder.status}
                  </span>
                </div>
              </div>
            </div>
            <button
              onClick={() => onNavigate('orders')}
              className="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold shadow-xs flex items-center gap-1.5 transition-all cursor-pointer shrink-0"
            >
              <span>Track Status</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Main Order Form Card */}
      <div className="bg-slate-900 border border-slate-800 rounded-3xl p-6 sm:p-8 shadow-2xl relative overflow-hidden">
        {reorderData && (
          <div className="mb-6 p-4 rounded-2xl bg-indigo-950/60 border border-indigo-500/30 flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-indigo-600/20 text-indigo-400 flex items-center justify-center shrink-0">
                <RotateCcw className="w-4 h-4" />
              </div>
              <div>
                <p className="text-xs sm:text-sm font-semibold text-white">Reorder Configuration Loaded</p>
                <p className="text-[11px] sm:text-xs text-indigo-300">Previous service, category & quantity pre-selected. Enter/review your target URL and place order.</p>
              </div>
            </div>
            {onClearReorderData && (
              <button
                type="button"
                onClick={onClearReorderData}
                className="text-xs text-slate-400 hover:text-slate-200 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 transition-colors shrink-0 cursor-pointer"
              >
                Reset
              </button>
            )}
          </div>
        )}
        
        {reorderDiscontinuedNotice && (
          <div className="mb-6 p-4 rounded-2xl bg-amber-950/60 border border-amber-500/40 text-amber-200 text-xs sm:text-sm flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold text-white">Notice: Discontinued Service</p>
              <p className="text-amber-300/90 text-xs mt-0.5">{reorderDiscontinuedNotice}</p>
            </div>
          </div>
        )}

        {/* Platform Selection Bar */}
        <div className="mb-6">
          <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-2.5">
            1. Select Platform
          </label>
          <div className="flex flex-wrap gap-2">
            {[
              { id: 'all', label: 'All Platforms' },
              { id: 'instagram', label: 'Instagram' },
              { id: 'youtube', label: 'YouTube' },
              { id: 'telegram', label: 'Telegram' },
              { id: 'snapchat', label: 'Snapchat' },
              { id: 'facebook', label: 'Facebook' },
              { id: 'twitter', label: 'X / Twitter' },
              { id: 'spotify', label: 'Spotify' },
              { id: 'tiktok', label: 'TikTok' },
              { id: 'discord', label: 'Discord' },
              { id: 'traffic', label: 'Website Traffic' },
            ].map(p => (
              <button
                key={p.id}
                type="button"
                onClick={() => { 
                  setSelectedPlatform(p.id); 
                  setSelectedCategory(''); 
                  setSelectedServiceId(''); 
                }}
                className={`px-3.5 py-2 rounded-xl text-xs font-medium transition-all cursor-pointer ${
                  selectedPlatform === p.id
                    ? 'bg-indigo-600 text-white shadow-lg shadow-indigo-600/30 font-semibold'
                    : 'bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800 hover:border-slate-700'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        {/* Error Alert */}
        {errorMessage && (
          <div className="mb-6 p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs sm:text-sm flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
              <span>{errorMessage}</span>
            </div>
            {!isBalanceSufficient && user && (
              <button
                onClick={() => onNavigate('wallet')}
                className="px-3 py-1 bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold rounded-lg shrink-0 transition-colors"
              >
                Add Funds
              </button>
            )}
          </div>
        )}

        <form onSubmit={handleSubmitOrder} className="space-y-6">
          {/* Category Dropdown */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-2">
              2. Category
            </label>
            <select
              value={selectedCategory}
              onChange={(e) => { setSelectedCategory(e.target.value); setSelectedServiceId(''); }}
              className="w-full bg-slate-950 border border-slate-700/80 rounded-xl px-4 py-3 text-sm text-white focus:outline-hidden focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all"
            >
              {availableCategories.map(cat => (
                <option key={cat} value={cat} className="bg-slate-950 text-white">
                  {cat}
                </option>
              ))}
            </select>
          </div>

          {/* Service Dropdown & Assistant */}
          <div>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-2">
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider">
                3. Service
              </label>

              {/* Fast Filter Chips (कम पैसे वाला / Refill / Fast) */}
              {availableServices.length > 1 && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setServiceFilterMode('all')}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer ${
                      serviceFilterMode === 'all'
                        ? 'bg-indigo-600 text-white font-semibold'
                        : 'bg-slate-800 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    All ({availableServices.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setServiceFilterMode('cheapest');
                      if (cheapestServiceInCategory) {
                        setSelectedServiceId(cheapestServiceInCategory.id);
                      }
                    }}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer flex items-center gap-1 ${
                      serviceFilterMode === 'cheapest'
                        ? 'bg-emerald-600 text-white font-semibold shadow-xs'
                        : 'bg-emerald-950/60 text-emerald-300 border border-emerald-500/30 hover:bg-emerald-900/50'
                    }`}
                    title="Sort by lowest price (कम पैसे वाला)"
                  >
                    <TrendingDown className="w-3 h-3" />
                    <span>कम पैसे वाला (Lowest Price)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setServiceFilterMode('refill')}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer flex items-center gap-1 ${
                      serviceFilterMode === 'refill'
                        ? 'bg-indigo-600 text-white font-semibold'
                        : 'bg-slate-800 text-slate-400 hover:text-slate-200'
                    }`}
                    title="Only show refill/non-drop services"
                  >
                    <ShieldCheck className="w-3 h-3" />
                    <span>Non-Drop / Refill</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setServiceFilterMode('instant')}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer flex items-center gap-1 ${
                      serviceFilterMode === 'instant'
                        ? 'bg-indigo-600 text-white font-semibold'
                        : 'bg-slate-800 text-slate-400 hover:text-slate-200'
                    }`}
                    title="Only show instant/fast delivery services"
                  >
                    <Zap className="w-3 h-3" />
                    <span>Fast / Instant</span>
                  </button>
                </div>
              )}
            </div>

            {/* In-category search if more than 5 services */}
            {availableServices.length > 5 && (
              <div className="relative mb-2">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  value={serviceSearch}
                  onChange={(e) => setServiceSearch(e.target.value)}
                  placeholder="Search inside this category (e.g. non-drop, cheap, real, speed)..."
                  className="w-full bg-slate-950/90 border border-slate-800 rounded-xl pl-9 pr-14 py-2 text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-indigo-500 transition-all"
                />
                {serviceSearch && (
                  <button
                    type="button"
                    onClick={() => setServiceSearch('')}
                    className="absolute right-3 top-2 text-[11px] text-slate-400 hover:text-white"
                  >
                    Clear
                  </button>
                )}
              </div>
            )}

            {/* 1-Click Recommendation Helper Banner */}
            {cheapestServiceInCategory && cheapestServiceInCategory.id !== selectedServiceId && (
              <div className="mb-2.5 p-2.5 rounded-xl bg-emerald-950/40 border border-emerald-500/30 flex items-center justify-between gap-3 text-xs animate-in fade-in duration-150">
                <div className="flex items-center gap-2 text-emerald-300 min-w-0">
                  <Sparkles className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span className="truncate">
                    <strong className="text-white">Cheapest (कम पैसे वाला):</strong> #{cheapestServiceInCategory.id} - {cheapestServiceInCategory.name} at <strong className="text-emerald-200">{formatCurrency(cheapestServiceInCategory.rate)}/1k</strong>
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedServiceId(cheapestServiceInCategory.id);
                    setServiceFilterMode('cheapest');
                  }}
                  className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-[11px] shrink-0 transition-colors shadow-xs cursor-pointer flex items-center gap-1"
                >
                  <TrendingDown className="w-3 h-3" />
                  <span>Select</span>
                </button>
              </div>
            )}

            {/* Service Select Dropdown */}
            <select
              value={selectedServiceId}
              onChange={(e) => setSelectedServiceId(Number(e.target.value))}
              className="w-full bg-slate-950 border border-slate-700/80 rounded-xl px-4 py-3 text-sm text-white focus:outline-hidden focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all font-medium"
            >
              {displayServices.length === 0 ? (
                <option value="" disabled className="bg-slate-950 text-slate-400">
                  No services matching current filter. Click &quot;All&quot; above to view all.
                </option>
              ) : (
                displayServices.map((srv, idx) => (
                  <option key={`order-srv-${srv.id || idx}-${idx}`} value={srv.id} className="bg-slate-950 text-white">
                    #{srv.id} - {srv.name} — {formatCurrency(srv.rate)}/1k
                  </option>
                ))
              )}
            </select>
          </div>

          {/* Service Info Box */}
          {selectedService && (
            <div className="bg-slate-950/80 border border-slate-800 rounded-2xl p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
                <div className="flex items-center gap-2">
                  <PlatformBadge service={selectedService} />
                  <span className="text-xs text-slate-400 font-mono">ID: #{selectedService.id}</span>
                </div>
                <div className="flex items-center gap-4 text-xs">
                  <span className="text-slate-400">
                    Min: <strong className="text-white font-mono">{selectedService.min != null ? Number(selectedService.min).toLocaleString() : '-'}</strong>
                  </span>
                  <span className="text-slate-400">
                    Max: <strong className="text-white font-mono">{selectedService.max != null ? Number(selectedService.max).toLocaleString() : '-'}</strong>
                  </span>
                  <span className="text-emerald-400 font-bold font-mono">
                    {formatCurrency(selectedService.rate)} / 1000
                  </span>
                </div>
              </div>

              {selectedService.description && (
                <div className="text-xs text-slate-300 leading-relaxed bg-slate-900/60 p-3 rounded-xl border border-slate-800/60">
                  <div className="flex items-center gap-1.5 text-indigo-400 font-semibold mb-1">
                    <Info className="w-3.5 h-3.5" />
                    <span>Service Description & Guarantee</span>
                  </div>
                  <p className="whitespace-pre-line">{selectedService.description}</p>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-4 text-xs text-slate-400 pt-1">
                <div className="flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-indigo-400" />
                  <span>Speed: <strong className="text-slate-200">{selectedService.averageTime}</strong></span>
                </div>
                <div className="flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Refill Guarantee: <strong className="text-slate-200">{selectedService.refill ? 'Available (30 Days)' : 'No Refill'}</strong></span>
                </div>
              </div>
            </div>
          )}

          {/* Link / URL Input */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-2">
              4. Target Link / Profile / Post URL
            </label>
            <div className="relative">
              <LinkIcon className="w-4 h-4 text-slate-500 absolute left-3.5 top-3.5" />
              <input
                type="text"
                required
                value={link}
                onChange={(e) => setLink(e.target.value)}
                placeholder="https://instagram.com/p/... or https://youtube.com/watch?v=..."
                className="w-full bg-slate-950 border border-slate-700/80 rounded-xl pl-10 pr-4 py-3 text-sm text-white placeholder-slate-500 focus:outline-hidden focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all font-mono"
              />
            </div>
            <p className="text-[11px] text-slate-500 mt-1">Make sure the account or post is public.</p>
          </div>

          {/* Quantity Input / Custom Comments Input & Charge Calculation */}
          {isCustomComments ? (
            <div className="space-y-4">
              <div>
                <div className="flex items-center justify-between mb-2">
                  <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider">
                    5. Comments (1 per line)
                  </label>
                  <span className="text-[11px] text-indigo-400 font-mono font-medium">
                    1 comment per line
                  </span>
                </div>
                <textarea
                  required
                  rows={5}
                  value={customComments}
                  onChange={(e) => handleCommentsChange(e.target.value)}
                  placeholder="Enter your comments, one per line:&#10;Great post!&#10;Loved this picture 🔥&#10;Very informative!"
                  className={`w-full bg-slate-950 border rounded-xl p-3.5 text-sm text-white placeholder-slate-500 focus:outline-hidden transition-all font-mono leading-relaxed ${
                    commentsValidation && !commentsValidation.isValid
                      ? 'border-amber-500/80 focus:border-amber-500 focus:ring-1 focus:ring-amber-500'
                      : commentsValidation && commentsValidation.isValid
                      ? 'border-emerald-500/80 focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500'
                      : 'border-slate-700/80 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500'
                  }`}
                />
                <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-slate-400 mt-1.5 px-1">
                  <span>Enter each comment on a new line. Empty lines are ignored.</span>
                  <span>
                    Min: <strong className="text-slate-200">{selectedService?.min != null ? Number(selectedService.min).toLocaleString() : '-'}</strong> • Max: <strong className="text-slate-200">{selectedService?.max != null ? Number(selectedService.max).toLocaleString() : '-'}</strong>
                  </span>
                </div>

                {/* Real-time Validation Message Banner */}
                {commentsValidation && !commentsValidation.isValid && (
                  <div className="mt-2.5 flex items-start gap-2.5 text-xs text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded-xl px-3.5 py-2.5">
                    <AlertCircle className="w-4 h-4 shrink-0 text-amber-400 mt-0.5" />
                    <div>
                      <span className="font-semibold block">{commentsValidation.error}</span>
                      <span className="text-[11px] text-amber-400/80">
                        {commentsValidation.type === 'below_min'
                          ? `Please add at least ${(Number(selectedService?.min) || 0) - (typeof quantity === 'number' ? quantity : 0)} more comment(s) to reach the minimum of ${(Number(selectedService?.min) || 0).toLocaleString()}.`
                          : `Please remove ${(typeof quantity === 'number' ? quantity : 0) - (Number(selectedService?.max) || 0)} comment(s) to stay within the maximum limit of ${(Number(selectedService?.max) || 0).toLocaleString()}.`}
                      </span>
                    </div>
                  </div>
                )}

                {commentsValidation && commentsValidation.isValid && (typeof quantity === 'number' && quantity > 0) && (
                  <div className="mt-2.5 flex items-center gap-2 text-xs text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 rounded-xl px-3.5 py-2">
                    <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
                    <span>
                      Valid: <strong>{quantity} comments</strong> entered (Meets min {(Number(selectedService?.min) || 0).toLocaleString()} / max {(Number(selectedService?.max) || 0).toLocaleString()})
                    </span>
                  </div>
                )}
              </div>

              {/* Automatic Calculated Quantity & Live Charge Box */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className={`bg-slate-950 border rounded-xl p-3.5 flex flex-col justify-center transition-colors ${
                  commentsValidation && !commentsValidation.isValid
                    ? 'border-amber-500/40 bg-amber-950/10'
                    : commentsValidation && commentsValidation.isValid
                    ? 'border-emerald-500/40 bg-emerald-950/10'
                    : 'border-slate-800'
                }`}>
                  <div className="flex items-center justify-between">
                    <div className="text-[11px] text-slate-400 font-medium">Calculated Quantity</div>
                    {commentsValidation && !commentsValidation.isValid && (
                      <span className="text-[10px] font-semibold text-amber-400 bg-amber-500/20 px-1.5 py-0.5 rounded">
                        {commentsValidation.type === 'below_min' ? 'BELOW MIN' : 'EXCEEDS MAX'}
                      </span>
                    )}
                    {commentsValidation && commentsValidation.isValid && (
                      <span className="text-[10px] font-semibold text-emerald-400 bg-emerald-500/20 px-1.5 py-0.5 rounded">
                        VALID
                      </span>
                    )}
                  </div>
                  <div className="flex items-baseline gap-2 mt-0.5">
                    <span className={`text-2xl font-black font-mono tracking-tight ${
                      commentsValidation && !commentsValidation.isValid ? 'text-amber-400' : 'text-white'
                    }`}>
                      {quantity || 0}
                    </span>
                    <span className="text-xs text-slate-400">comments</span>
                  </div>
                </div>

                <div className="bg-slate-950 border border-slate-800 rounded-xl p-3.5 flex flex-col justify-center">
                  <div className="text-[11px] text-slate-400 font-medium">Total Charge (Server Calculated)</div>
                  <div className="text-2xl font-black text-emerald-400 font-mono tracking-tight mt-0.5">
                    {formatCurrency(calculatedCharge)}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-2">
                  5. Quantity
                </label>
                <div className="relative">
                  <Hash className="w-4 h-4 text-slate-500 absolute left-3.5 top-3.5" />
                  <input
                    type="number"
                    required
                    min={selectedService?.min || 10}
                    max={selectedService?.max || 100000}
                    value={quantity}
                    onChange={(e) => setQuantity(e.target.value === '' ? '' : parseInt(e.target.value, 10))}
                    placeholder={`Min: ${selectedService?.min || 10}`}
                    className="w-full bg-slate-950 border border-slate-700/80 rounded-xl pl-10 pr-4 py-3 text-sm text-white placeholder-slate-500 focus:outline-hidden focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all font-mono"
                  />
                </div>
              </div>

              {/* Live Charge Box */}
              <div className="bg-slate-950 border border-slate-800 rounded-xl p-3.5 flex flex-col justify-center">
                <div className="text-[11px] text-slate-400 font-medium">Total Charge (Server Calculated)</div>
                <div className="text-2xl font-black text-emerald-400 font-mono tracking-tight mt-0.5">
                  {formatCurrency(calculatedCharge)}
                </div>
              </div>
            </div>
          )}

          {/* Submit Button */}
          <div className="pt-2">
            {!user ? (
              <button
                type="button"
                onClick={onOpenAuthModal}
                className="w-full py-3.5 px-6 rounded-2xl bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-500 hover:to-purple-500 text-white font-bold text-sm shadow-xl shadow-indigo-600/30 flex items-center justify-center gap-2 transition-all cursor-pointer"
              >
                <span>Sign In to Place Order</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            ) : !isBalanceSufficient ? (
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => onNavigate('wallet')}
                  className="w-full py-3.5 px-6 rounded-2xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold text-sm shadow-xl shadow-emerald-600/30 flex items-center justify-center gap-2 transition-all cursor-pointer"
                >
                  <Wallet className="w-4 h-4" />
                  <span>Add Funds to Wallet (Need {formatCurrency(calculatedCharge - user.walletBalance)} more)</span>
                </button>
              </div>
            ) : (
              <button
                type="submit"
                disabled={
                  isSubmitting || 
                  !selectedService || 
                  !quantity || 
                  Number(quantity) <= 0 ||
                  (isCustomComments && (Number(quantity) < selectedService.min || Number(quantity) > selectedService.max)) ||
                  (!isCustomComments && (Number(quantity) < selectedService.min || Number(quantity) > selectedService.max))
                }
                className="w-full py-3.5 px-6 rounded-2xl bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-500 hover:to-purple-500 text-white font-bold text-sm shadow-xl shadow-indigo-600/30 flex items-center justify-center gap-2 transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                {isSubmitting ? (
                  <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <>
                    <span>Confirm & Place Order ({formatCurrency(calculatedCharge)})</span>
                    <Sparkles className="w-4 h-4" />
                  </>
                )}
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
};
