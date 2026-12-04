/**
 * UI Rendering and Management for the Wallet App
 */
// (2026-07-13) Import safe CONFIG from firebase-config; prev: direct config.js
import { db, auth, doc, setDoc, onSnapshot, getDoc, serverTimestamp, CONFIG } from "./firebase-config.js";
import { CATEGORIES, getMerchantDisplay, displayCategoryName, formatLocalDate, showToast, log, triggerHaptic, createNotification, cleanAIText, formatAIAnalysisHTML, animateNumber, repairTextArtifacts, repairNotificationTextArtifacts } from "./app-utils.js";
import { LocalAI } from "./local-ai.js";

let switchSyncTimer = null;
let keyboardViewportBridgeInitialized = false;
const DASHBOARD_MONTH_FILTER_KEY = 'smartwallet_dashboard_month_filter';
const DASHBOARD_MONTH_FILTER_TS_KEY = 'smartwallet_dashboard_month_filter_ts';
const DASHBOARD_MONTH_FILTER_TTL_MS = 90 * 60 * 1000;
const BUDGET_WIDGET_MONTH_FILTER_KEY = 'smartwallet_budget_widget_month_filter';
const pesoSymbol = '\u20B1';
const txnBullet = '\u2022';
const maskedAccountNumber = `${txnBullet.repeat(4)} ${txnBullet.repeat(4)} ${txnBullet.repeat(4)} `;

function isExplicitYearMonthFilter(value) {
    return /^\d{4}-\d{2}$/.test(String(value || '').trim());
}

function normalizeDashboardFilterValue(value) {
    const normalized = String(value || '').trim();
    if (!normalized) return 'this_month';
    return normalized;
}

function getStoredDashboardMonthSelection() {
    try {
        const value = localStorage.getItem(DASHBOARD_MONTH_FILTER_KEY);
        const ts = Number(localStorage.getItem(DASHBOARD_MONTH_FILTER_TS_KEY) || '0');
        if (!value || !ts || (Date.now() - ts) > DASHBOARD_MONTH_FILTER_TTL_MS) {
            localStorage.removeItem(DASHBOARD_MONTH_FILTER_KEY);
            localStorage.removeItem(DASHBOARD_MONTH_FILTER_TS_KEY);
            return null;
        }
        return normalizeDashboardFilterValue(value);
    } catch (error) {
        return null;
    }
}

function persistDashboardMonthSelection(value) {
    const normalized = normalizeDashboardFilterValue(value);
    try {
        localStorage.setItem(DASHBOARD_MONTH_FILTER_KEY, normalized);
        localStorage.setItem(DASHBOARD_MONTH_FILTER_TS_KEY, String(Date.now()));
    } catch (error) {}
    return normalized;
}

function rehydrateDashboardFromCurrentTxns() {
    if (!Array.isArray(window.allTxns)) return;
    try { updateBalanceToThisMonth(window.allTxns, window.currentAccount); } catch (error) { console.warn('rehydrate balance failed:', error); }
    try { updateInsightCards(window.allTxns); } catch (error) { console.warn('rehydrate insights failed:', error); }
    try {
        if (typeof window.filterChart === 'function') window.filterChart();
        else drawTrendChart(window.allTxns);
    } catch (error) { console.warn('rehydrate chart filter failed:', error); }
    try { drawCashFlowChart(); } catch (error) { console.warn('rehydrate cash flow failed:', error); }
    try { detectSubscriptions(); } catch (error) { console.warn('rehydrate recurring failed:', error); }
    try { updateCategoryBudgetsUI(); } catch (error) { console.warn('rehydrate category budgets failed:', error); }
    try {
        if (!window.__freezeBudgetWidgetUI) {
            if (window.debouncedUpdateBudget) window.debouncedUpdateBudget();
            else updateTripleProgressBar();
        }
    } catch (error) { console.warn('rehydrate budget failed:', error); }
}

function getDashboardMonthContext(filterValue = null) {
    const activeValue = normalizeDashboardFilterValue(
        filterValue
        || document.getElementById('chart-filter')?.value
        || getStoredDashboardMonthSelection()
        || 'this_month'
    );
    const explicitMonth = isExplicitYearMonthFilter(activeValue);
    const referenceDate = explicitMonth
        ? (() => {
            const [year, month] = activeValue.split('-').map(Number);
            return new Date(year, month - 1, 1);
        })()
        : new Date();
    const previousDate = new Date(referenceDate.getFullYear(), referenceDate.getMonth() - 1, 1);
    const labelTitle = referenceDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    return {
        filterValue: activeValue,
        explicitMonth,
        referenceDate,
        previousDate,
        year: referenceDate.getFullYear(),
        monthIndex: referenceDate.getMonth(),
        monthKey: `${referenceDate.getFullYear()}-${String(referenceDate.getMonth() + 1).padStart(2, '0')}`,
        labelTitle,
        labelUpper: labelTitle.toUpperCase(),
        labelShort: referenceDate.toLocaleDateString('en-US', { month: 'short', year: 'numeric' }).toUpperCase()
    };
}

function isRecentBudgetNotificationSnapshot(snapshot) {
    const generatedAtMs = Number(snapshot?.generatedAtMs || 0);
    return generatedAtMs > 0 && (Date.now() - generatedAtMs) <= 120000;
}

function getBudgetWidgetMonthSelection() {
    try {
        const selectValue = document.getElementById('budget-month-filter')?.value;
        const storedValue = localStorage.getItem(BUDGET_WIDGET_MONTH_FILTER_KEY);
        return normalizeDashboardFilterValue(
            selectValue
            || storedValue
            || document.getElementById('chart-filter')?.value
            || 'this_month'
        );
    } catch (error) {
        return normalizeDashboardFilterValue(document.getElementById('chart-filter')?.value || 'this_month');
    }
}

function persistBudgetWidgetMonthSelection(value) {
    const normalized = normalizeDashboardFilterValue(value);
    try {
        localStorage.setItem(BUDGET_WIDGET_MONTH_FILTER_KEY, normalized);
    } catch (error) {}
    return normalized;
}

function getBudgetWidgetMonthContext(filterValue = null) {
    return getDashboardMonthContext(filterValue || getBudgetWidgetMonthSelection());
}

function getBudgetWidgetMonthOptions() {
    const history = window.safeToSpendConfig?.budgetProfileHistory || {};
    const keys = new Set();
    const currentMonthKey = getDashboardMonthContext('this_month').monthKey;
    keys.add(currentMonthKey);

    Object.keys(history).forEach((key) => {
        if (/^\d{4}-\d{2}$/.test(key)) keys.add(key);
    });

    for (let i = 1; i <= 12; i++) {
        const date = new Date();
        date.setDate(1);
        date.setMonth(date.getMonth() - i);
        keys.add(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`);
    }

    return [...keys]
        .sort((a, b) => b.localeCompare(a))
        .map((monthKey) => ({
            value: monthKey,
            label: getDashboardMonthContext(monthKey).labelTitle
        }));
}

function populateBudgetMonthFilter() {
    const select = document.getElementById('budget-month-filter');
    if (!select) return;

    const options = getBudgetWidgetMonthOptions();
    const storedValue = localStorage.getItem(BUDGET_WIDGET_MONTH_FILTER_KEY);
    const chartValue = document.getElementById('chart-filter')?.value;
    let preferred = normalizeDashboardFilterValue(
        storedValue
        || (isExplicitYearMonthFilter(chartValue) ? chartValue : '')
        || getDashboardMonthContext('this_month').monthKey
    );

    if (!options.some((opt) => opt.value === preferred)) {
        options.unshift({
            value: preferred,
            label: getDashboardMonthContext(preferred).labelTitle
        });
    }

    select.innerHTML = options.map((opt) => `<option value="${opt.value}">${opt.label}</option>`).join('');
    select.value = preferred;
    select.title = 'Choose a saved month to review budget progress';
}

function setBudgetMonthSelection(value) {
    const normalized = persistBudgetWidgetMonthSelection(value);
    const select = document.getElementById('budget-month-filter');
    const previousValue = select?.value || '';
    const shouldSavePrevious = previousValue && previousValue !== normalized && typeof window.saveCurrentBudgetModalProfile === 'function';
    if (shouldSavePrevious) {
        try {
            window.saveCurrentBudgetModalProfile('month-switch');
        } catch (error) {
            console.warn('Failed to auto-save previous budget month before switching', error);
        }
    }
    if (select && select.value !== normalized) {
        select.value = normalized;
    }
    if (typeof window.updateTripleProgressBar === 'function') {
        window.updateTripleProgressBar();
    }
    if (typeof window.loadBudgetModalMonthProfile === 'function') {
        window.loadBudgetModalMonthProfile(normalized);
    }
    return normalized;
}

function isCurrentBudgetNotificationSnapshot(snapshot) {
    if (!snapshot || !snapshot.liveReady) return false;
    if (!isRecentBudgetNotificationSnapshot(snapshot)) return false;
    if (snapshot.filterVal !== 'this_month') return false;
    const currentMonthKey = getBudgetProgressMonthKey();
    return String(snapshot?.monthKey || '') === currentMonthKey;
}

if (typeof window !== 'undefined') {
    window.getStoredDashboardMonthSelection = getStoredDashboardMonthSelection;
    window.persistDashboardMonthSelection = persistDashboardMonthSelection;
    window.getDashboardMonthContext = getDashboardMonthContext;
    window.getBudgetWidgetMonthSelection = getBudgetWidgetMonthSelection;
    window.persistBudgetWidgetMonthSelection = persistBudgetWidgetMonthSelection;
    window.getBudgetWidgetMonthContext = getBudgetWidgetMonthContext;
    window.populateBudgetMonthFilter = populateBudgetMonthFilter;
    window.setBudgetMonthSelection = setBudgetMonthSelection;
}

/** Gmail inbox sync is heavy; defer it so account switches stay responsive. */
function scheduleDeferredInboxSyncForAccount(accountId) {
    if (typeof window === 'undefined') return;
    if (accountId !== 'atome' && accountId !== 'bpi') return;
    const token = localStorage.getItem('g_access_token');
    const tokenIssuedAt = parseInt(localStorage.getItem('g_token_issued_at') || '0', 10);
    const TOKEN_MAX_AGE = 50 * 60 * 1000;
    if (!token || Date.now() - tokenIssuedAt >= TOKEN_MAX_AGE) return;
    if (switchSyncTimer) clearTimeout(switchSyncTimer);
    switchSyncTimer = setTimeout(() => {
        if (window.currentAccount !== accountId || window.isSyncing) return;
        import('./app-data.js').then((m) => {
            const run = () => {
                if (window.currentAccount !== accountId || window.isSyncing) return;
                if (m.handleScan) m.handleScan(8, false);
            };
            if (typeof requestIdleCallback === 'function') {
                requestIdleCallback(run, { timeout: 12000 });
            } else {
                setTimeout(run, 400);
            }
        });
    }, 2800);
}

function resolveFocusableTarget(targetOrId) {
    if (typeof targetOrId === 'string') {
        return document.getElementById(targetOrId);
    }
    return targetOrId instanceof HTMLElement ? targetOrId : null;
}

function getModalScrollHost(target) {
    if (!(target instanceof HTMLElement)) return null;
    return target.closest('.custom-modal, .dialog-card, .goals-modal-card, .accounts-modal-content, .calendar-modal-content');
}

function keepFieldVisibleInModal(target, behavior = 'smooth') {
    if (!(target instanceof HTMLElement)) return;
    if (!target.matches('input, textarea, select, [contenteditable="true"]')) return;

    const modal = target.closest('.modal-overlay.show, .dialog-overlay.show, .goals-modal-overlay.show, .accounts-modal-overlay.visible');
    if (!modal) return;

    const viewport = window.visualViewport;
    const viewportTop = viewport?.offsetTop || 0;
    const viewportHeight = viewport?.height || window.innerHeight || document.documentElement.clientHeight || 0;
    const viewportBottom = viewportTop + viewportHeight;
    const keyboardLift = Math.max(0, parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--app-keyboard-lift')) || 0);
    const targetRect = target.getBoundingClientRect();
    const visibleTop = viewportTop + Math.max(14, keyboardLift > 0 ? 10 : 24);
    const visibleBottom = viewportBottom - Math.max(14, keyboardLift > 0 ? 18 : 24);
    const scrollHost = getModalScrollHost(target);

    if (scrollHost instanceof HTMLElement) {
        const hostRect = scrollHost.getBoundingClientRect();
        const hostTopLimit = Math.max(hostRect.top + 16, visibleTop);
        const hostBottomLimit = Math.min(hostRect.bottom - 16, visibleBottom);
        let delta = 0;

        if (targetRect.bottom > hostBottomLimit) {
            delta = targetRect.bottom - hostBottomLimit;
        } else if (targetRect.top < hostTopLimit) {
            delta = targetRect.top - hostTopLimit;
        }

        if (Math.abs(delta) > 1) {
            scrollHost.scrollTo({
                top: Math.max(0, scrollHost.scrollTop + delta),
                behavior
            });
        }
        return;
    }

    if (targetRect.top < visibleTop || targetRect.bottom > visibleBottom) {
        target.scrollIntoView({ block: 'center', inline: 'nearest', behavior });
    }
}

function focusFieldWithoutPageJump(targetOrId, delay = 0) {
    const runFocus = () => {
        const target = resolveFocusableTarget(targetOrId);
        if (!(target instanceof HTMLElement)) return;

        try {
            target.focus({ preventScroll: true });
        } catch (error) {
            target.focus();
        }

        window.setTimeout(() => keepFieldVisibleInModal(target, 'smooth'), 40);
        window.setTimeout(() => keepFieldVisibleInModal(target, 'smooth'), 220);
    };

    if (delay > 0) {
        window.setTimeout(runFocus, delay);
        return;
    }

    runFocus();
}

window.focusFieldWithoutPageJump = focusFieldWithoutPageJump;
window.keepFieldVisibleInModal = keepFieldVisibleInModal;

function triggerSoftFadeInElement(el) {
    if (!el) return;
    el.classList.remove('fade-in-soft');
    void el.offsetWidth;
    el.classList.add('fade-in-soft');
    window.clearTimeout(el._fadeInSoftTimer);
    el._fadeInSoftTimer = window.setTimeout(() => {
        el.classList.remove('fade-in-soft');
    }, 320);
}

function shouldShowTxnLogos() {
    return window.showLogos !== false;
}

/* [FIX 2026-06-26: Updated detectTxnLogo with the full set of brand logos (adding Atome, Google, Seaoil, Petron, Ayala, and fixing Lazada extension from .jpg to .png to match actual assets) and exposed detectTxnLogo on the global window object so that budget transaction rendering in index.html can detect and draw brand badges on wants-txn, needs-txn, and savings-txn cards] */
function detectTxnLogo(mappedName = "") {
    // (2026-07-13) Check user-customized merchant logos first; prev: hardcoded only
    if (typeof window.resolveCustomMerchantLogo === 'function') {
        const customLogo = window.resolveCustomMerchantLogo(mappedName);
        if (customLogo !== undefined) return customLogo;
    }
    const mUpper = String(mappedName || "").toUpperCase();
    if (mUpper.includes('JOLLIBEE')) return 'logos/jollibee.png';
    if (mUpper.includes('MCDO') || mUpper.includes('MCDONALDS')) return 'logos/mcdo.png';
    if (mUpper.includes('SHELL')) return 'logos/shell.png';
    if (mUpper.includes('SHOPEE')) return 'logos/shopee.png';
    if (mUpper.includes('LAZADA')) return 'logos/lazada.png';
    if (mUpper.includes('GLOBE') || mUpper.includes('GOMO')) return 'logos/globe.png';
    if (mUpper.includes('SM') || mUpper.includes('SM STORE')) return 'logos/sm.png';
    if (mUpper.includes('SPOTIFY')) return 'logos/spotify.png';
    if (mUpper.includes('TIKTOK')) return 'logos/tiktokshop.png';
    if (mUpper.includes('TECFUEL')) return 'logos/tecfuel.png';
    if (mUpper.includes('SEAOIL') || mUpper.includes('LOCQ')) return 'logos/seaoil.png';
    if (mUpper.includes('ATOME PAYMENT') || mUpper.includes('ATOMEPAYMENT') || mUpper === 'ATOME' || mUpper.startsWith('ATOME ')) return 'logos/atome.png';
    if (mUpper.includes('GOOGLE ONE') || mUpper.includes('GOOGLE')) return 'logos/google.png';
    if (mUpper.includes('AYALA')) return 'logos/ayala.png';
    if (mUpper.includes('PETRON')) return 'logos/petron.png';
    if (mUpper.includes('MR DIY')) return 'logos/mrdiy.png';
    if (mUpper.includes('METRO')) return 'logos/supermetro.png';
    if (mUpper.includes('7 11') || mUpper.includes('7/11')) return 'logos/711.png';
    if (mUpper.includes('WATSONS')) return 'logos/watsons.png';
    if (mUpper.includes('J AND L')) return 'logos/jandlmall.png';
    if (mUpper.includes('TRADERSCONNECT')) return 'logos/tradersconnect.png';
    return null;
}
window.detectTxnLogo = detectTxnLogo;

function getTxnNoteColor(mappedCategory, isRefund, isReimbursed) {
    if (mappedCategory === 'Savings' || mappedCategory === 'Income' || mappedCategory === 'Life & Entertainment' || mappedCategory === 'Sport') {
        return '#16a34a';
    }
    if (isRefund || isReimbursed) return '#f59e0b';
    return (window.categoryConfig && window.categoryConfig[mappedCategory]?.darkColor) || '#475569';
}
window.getTxnNoteColor = getTxnNoteColor;

function normalizeBudgetCategoryLabel(categoryId) {
    const label = typeof window.displayCategoryName === 'function'
        ? window.displayCategoryName(categoryId)
        : categoryId;
    return String(label || '').trim().toLowerCase();
}

function getTxnBudgetAllocations(t, mapped = null) {
    // [FIXED: 2026-06-27 - Exposed getTxnBudgetAllocations to window for categorization alignment in index.html - Antigravity]
    window.getTxnBudgetAllocations = getTxnBudgetAllocations;
    const allocations = [];
    if (!t || t.excluded || t.refund || t.reimbursed) return allocations;
    // (2026-08-01) N/A and income bail out before split check; prev: stale budgetSplit caused phantom bar totals
    const manualBucket = String(t.manualBudgetCategory || '').trim().toLowerCase();
    if (manualBucket === 'n/a') return allocations;
    if (t.type === 'income' || t.isIncome) return allocations;

    // (2026-07-13) Support signed/zero amounts for cash logs; prev: Math.abs blocked them
    const isCashLog = t.account === 'budget_manual';
    const rawAmt = Number(t.manualAmount !== undefined ? t.manualAmount : (t.amount || 0)) || 0;
    const amount = isCashLog ? rawAmt : Math.abs(rawAmt);
    if (!isCashLog && !amount) return allocations;

    const split = t.budgetSplit;
    if (split && typeof split === 'object') {
        const splitNeeds = Number(split.needs) || 0;
        const splitWants = Number(split.wants) || 0;
        const splitSavings = Number(split.savings) || 0;
        const splitNa = Number(split.na) || 0;
        const hasSplitAllocation = splitNeeds > 0 || splitWants > 0 || splitSavings > 0 || splitNa > 0;
        if (hasSplitAllocation) {
            if (splitNeeds > 0) allocations.push({ bucket: 'needs', amount: splitNeeds });
            if (splitWants > 0) allocations.push({ bucket: 'wants', amount: splitWants });
            if (splitSavings > 0) allocations.push({ bucket: 'savings', amount: splitSavings });
            return allocations;
        }
    }

    if (['needs', 'wants', 'savings'].includes(manualBucket)) {
        allocations.push({ bucket: manualBucket, amount });
        return allocations;
    }

    const categoryId = mapped?.category || t.manualCategory || t.category || '';
    const categoryLabel = normalizeBudgetCategoryLabel(categoryId);
    const needsCats = ['education', 'service', 'vehicle', 'transportation', 'travel', 'financial expenses', 'financial expense'];
    const wantsCats = ['shopping', 'online shopping', 'food & drinks', 'life & entertainment', 'sport'];
    const savingsCats = ['savings', 'investments'];

    if (needsCats.includes(categoryLabel)) allocations.push({ bucket: 'needs', amount });
    else if (wantsCats.includes(categoryLabel)) allocations.push({ bucket: 'wants', amount });
    else if (savingsCats.includes(categoryLabel)) allocations.push({ bucket: 'savings', amount });

    return allocations;
}

function getTxnBudgetDotHTML(t, mapped, isIncome, isRefund, isReimbursed) {
    if (t.excluded || isIncome || isRefund || isReimbursed || mapped.category === 'Credit Card Payment') return '';

    const detectedBudget = getTxnBudgetAllocations(t, mapped)[0]?.bucket || '';

    const dotColors = { needs: '#3b82f6', wants: '#F5BE27', savings: '#22c55e' };
    if (!detectedBudget || !dotColors[detectedBudget]) return '';
    return `<span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:${dotColors[detectedBudget]};margin-left:6px;vertical-align:middle;"></span>`;
}

function initKeyboardViewportBridge() {
    if (keyboardViewportBridgeInitialized || typeof document === 'undefined') return;
    keyboardViewportBridgeInitialized = true;

    const root = document.documentElement;
    const updateMetrics = () => {
        const viewport = window.visualViewport;
        const layoutHeight = window.innerHeight || document.documentElement.clientHeight || 0;
        const visualHeight = viewport?.height || layoutHeight;
        const offsetTop = viewport?.offsetTop || 0;
        const rawLift = Math.max(0, Math.round(layoutHeight - visualHeight - offsetTop));
        const keyboardLift = rawLift > 90 ? rawLift : 0;

        root.style.setProperty('--app-visual-height', `${Math.round(visualHeight)}px`);
        root.style.setProperty('--app-visual-offset-top', `${Math.round(offsetTop)}px`);
        root.style.setProperty('--app-keyboard-lift', `${keyboardLift}px`);
        document.body?.classList.toggle('keyboard-active', keyboardLift > 0);

        const activeField = document.activeElement;
        if (activeField instanceof HTMLElement) {
            window.requestAnimationFrame(() => keepFieldVisibleInModal(activeField, 'smooth'));
        }
    };

    const centerFocusedField = (target) => {
        if (!(target instanceof HTMLElement)) return;
        if (!target.matches('input, textarea, select, [contenteditable="true"]')) return;
        const modal = target.closest('.modal-overlay.show, .dialog-overlay.show, .goals-modal-overlay.show, .accounts-modal-overlay.visible');
        if (!modal) return;
        window.setTimeout(() => {
            try {
                keepFieldVisibleInModal(target, 'smooth');
            } catch (e) {}
        }, 140);
        window.setTimeout(() => keepFieldVisibleInModal(target, 'smooth'), 260);
    };

    const viewport = window.visualViewport;
    if (viewport) {
        viewport.addEventListener('resize', updateMetrics, { passive: true });
        viewport.addEventListener('scroll', updateMetrics, { passive: true });
    }

    window.addEventListener('resize', updateMetrics, { passive: true });
    window.addEventListener('orientationchange', () => window.setTimeout(updateMetrics, 120), { passive: true });
    document.addEventListener('focusin', (event) => {
        updateMetrics();
        centerFocusedField(event.target);
    });
    document.addEventListener('focusout', () => window.setTimeout(updateMetrics, 80));

    updateMetrics();
}

// (2026-07-13) Helper for robust transaction date parsing; prev: direct new Date()
function parseTxnDateHelper(value) {
    if (!value) return null;
    if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
    if (typeof value.toDate === 'function') {
        try { const d = value.toDate(); if (d && !isNaN(d.getTime())) return d; } catch(e) {}
    }
    if (typeof value.toMillis === 'function') {
        try { const d = new Date(value.toMillis()); if (d && !isNaN(d.getTime())) return d; } catch(e) {}
    }
    if (typeof value.seconds === 'number') {
        const d = new Date(value.seconds * 1000);
        if (!isNaN(d.getTime())) return d;
    }
    if (typeof value === 'number') {
        const d = new Date(value < 1e12 ? value * 1000 : value);
        if (!isNaN(d.getTime())) return d;
    }
    if (typeof value === 'string') {
        let d = new Date(value);
        if (!isNaN(d.getTime())) return d;
        if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
            d = new Date(`${value}T12:00:00`);
            if (!isNaN(d.getTime())) return d;
        }
    }
    const fallback = new Date(value);
    return !isNaN(fallback.getTime()) ? fallback : null;
}

// Render Transaction History
export function renderHistory(txns) {
    // (2026-07-13) Deduplicate Atome by ref & date; prev: compound string key
    if (Array.isArray(txns)) {
        const seenIds = new Set();
        const seenAtomeKeys = new Set();
        txns = txns.filter(t => {
            if (!t || !t.id) return Boolean(t);
            if (seenIds.has(t.id)) return false;
            seenIds.add(t.id);
            if (window.currentAccount === 'atome') {
                const isSyncedOrAuto = t.isAutoGenerated || t.duplicatedFromAccount ||
                    (t.note && (t.note.includes('Synced from') || t.note.includes('BPI Sync'))) ||
                    (t.merchant && t.merchant.toUpperCase().includes('ATOME'));
                if (isSyncedOrAuto) {
                    const amt = Math.abs(Number(t.manualAmount !== undefined && t.manualAmount !== null ? t.manualAmount : (t.amount || 0))).toFixed(2);
                    const refMatch = (t.note || '').match(/Ref No:\s*([A-Z0-9]+)/i);
                    const refKey = refMatch ? refMatch[1].trim() : (t.refNumber || '');
                    let isoDate = '';
                    if (t.date) {
                        const pd = new Date(t.date);
                        isoDate = !isNaN(pd.getTime()) ? pd.toISOString().slice(0, 10) : String(t.date).slice(0, 10);
                    }
                    const key = refKey ? `ref_${refKey}_${amt}` : (isoDate ? `${isoDate}_${amt}` : `amt_${amt}`);
                    if (seenAtomeKeys.has(key)) return false;
                    seenAtomeKeys.add(key);
                }
            }
            return true;
        });
    }
    const container = document.getElementById('history-container');
    const fragment = document.createDocumentFragment();
    
    // Check visibility state ONCE at the start for consistency
    const isHidden = localStorage.getItem('balance_hidden') === 'true';
    
    if (window.drawTrendChart) window.drawTrendChart(txns);

    const groups = {};
    (txns || []).forEach(t => {
        const d = parseTxnDateHelper(t.date || t.createdAt);
        if (!d) return;
        const key = d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
        if (!groups[key]) groups[key] = { items: [], total: 0 };
        
        groups[key].items.push(t);
        const mappedSumCheck = getMerchantDisplay(t.merchant, t);
        if (!t.excluded && !t.refund && !t.reimbursed && mappedSumCheck.category !== 'Income') {
            const amt = t.manualAmount !== undefined ? t.manualAmount : (t.amount || 0);
            groups[key].total += amt;
        }
    });

    const entries = Object.entries(groups);
    // Ensure chronological order (descending)
    entries.sort((a, b) => {
        const dateA = parseTxnDateHelper(a[1].items[0]?.date || a[1].items[0]?.createdAt) || 0;
        const dateB = parseTxnDateHelper(b[1].items[0]?.date || b[1].items[0]?.createdAt) || 0;
        return dateB - dateA;
    });
    
    // (2026-07-13) Render top 2 months first, lazy-load rest on scroll; prev: 4 months
    const visibleEntries = entries.slice(0, window.historyLimit || 2);

    visibleEntries.forEach(([month, data], index) => {
        const accordion = document.createElement('div');
        accordion.className = 'month-accordion';
        
        const savedState = localStorage.getItem(`accordion_${month}`);
        const isCollapsed = savedState === 'collapsed' || (savedState === null && index !== 0);
        
        const header = document.createElement('div');
        header.className = `month-header ${isCollapsed ? 'collapsed' : ''}`;
        header.innerHTML = `
            <span class="month-title">${month}</span>
            <div class="month-header-actions" style="display:flex; align-items:center; gap:12px;"> <!-- COMMENT: 2026-07-01 - Labeled to identify container for month header action elements -->
                <span class="month-total privacy-mask" data-raw="₱${data.total.toLocaleString(undefined, {minimumFractionDigits:2})}">
                    ${isHidden ? '******' : '₱' + data.total.toLocaleString(undefined, {minimumFractionDigits:2})}
                </span>
                <i class="material-icons expand-icon">expand_more</i>
            </div>
        `;

        header.innerHTML = repairTextArtifacts(header.innerHTML);
        header.innerHTML = repairTextArtifacts(header.innerHTML);

        const content = document.createElement('div');
        content.className = `month-content ${isCollapsed ? 'collapsed' : ''}`;
        
        let contentHTML = '';
        data.items.forEach(t => {
            const mapped = getMerchantDisplay(t.merchant, t);
            const isIncome = mapped.category === 'Income';
            const isRefund = t.refund || false;
            const isReimbursed = t.reimbursed || false;
            const excludedClass = t.excluded ? 'txn-excluded' : '';
            
            const d = parseTxnDateHelper(t.date || t.createdAt) || new Date();
            const shortDate = d.toLocaleDateString('en-US', { day: '2-digit', month: 'short' });
            const amount = (t.manualAmount !== undefined ? t.manualAmount : (t.amount || 0));
            
            let displayNote = t.note || '';
            if (!displayNote && mapped.category === 'Vehicle') {
                displayNote = (amount > 250) ? "Car Refill" : "Motor Refill";
            }
            
            let displayAmtColor = '';
            let displayTitleColor = '';

            if (isIncome) {
                displayAmtColor = 'color: #16a34a;';
                displayTitleColor = 'color: #16a34a;';
            } else if (isRefund || isReimbursed) {
                displayAmtColor = 'color: #f59e0b;';
                displayTitleColor = 'color: #f59e0b;';
            } else if (mapped.category === 'Credit Card Payment') {
                displayAmtColor = 'color: #f59e0b;'; 
                displayTitleColor = 'color: #f59e0b;';
            } else {
                if (mapped.category === 'Savings') {
                    displayTitleColor = 'color: #16a34a;';
                } else if (Math.abs(amount) >= 1000) {
                    displayAmtColor = 'color: #ef4444;';
                } else if (window.currentAccount === 'bpi') {
                    displayAmtColor = 'color: #991b1b;';
                }
            }
            let displayName = mapped.name;
            if (mapped.category === 'Credit Card Payment') displayName = 'ATOME PAYMENT';
            
            // (2026-07-13) Add red dot to left side of partial reimbursement badge; prev: on right
            let reimbursedChip = '';
            if (isReimbursed) {
                const origAmt = Math.abs(Number(t.manualAmount !== undefined ? t.manualAmount : (t.amount || 0)));
                const paidAmt = t.reimbursementAmount !== undefined ? Number(t.reimbursementAmount) : origAmt;
                if (t.merchant && t.merchant.toUpperCase().includes('SHOPEE')) {
                    console.log("SHOPEE DEBUG (main list):", t.merchant, "origAmt:", origAmt, "paidAmt:", paidAmt, "t.reimbursementAmount:", t.reimbursementAmount);
                }
                // (2026-07-13) Always render red dot on unpaid reimbursement badges automatically; prev: session edit gate
                const showRedDot = (origAmt - paidAmt) > 0.01;
                const redDot = showRedDot ? `<span style="display:inline-block; width:5px; height:5px; border-radius:50%; background:#ef4444; margin-right:4px; vertical-align:middle;"></span>` : '';
                reimbursedChip = `<span class="reimbursed-badge">${redDot}REIMBURSED</span>`;
            }
            let refundChip = isRefund ? `<span class="refund-badge" style="display: inline-block; background: #fef3c7; color: #d97706; font-size: 9px; font-weight: 700; padding: 2px 6px; border-radius: 4px; margin-left: 6px; letter-spacing: 0.3px;">REFUNDED</span>` : '';
            
            const isPaymentDuplicate = t.duplicatedFromAccount === 'bpi' && window.currentAccount === 'atome' && mapped.name.toUpperCase().includes('ATOME PAYMENT');
            const paymentChip = isPaymentDuplicate ? '<span class="payment-badge" style="display: inline-block; background: #d1fae5; color: #059669; font-size: 9px; font-weight: 700; padding: 2px 6px; border-radius: 4px; margin-left: 6px; letter-spacing: 0.3px;">PAYMENT</span>' : '';
            
            const logo = detectTxnLogo(mapped.name);
            const logoHTML = logo ? `<div class="brand-badge" style="display: ${shouldShowTxnLogos() ? 'flex' : 'none'}"><img src="${logo}"></div>` : '';

            const budgetDotHTML = getTxnBudgetDotHTML(t, mapped, isIncome, isRefund, isReimbursed);
            const noteSafe = (t.note || '').replace(/"/g, '&quot;');
            contentHTML += `
                <div class="txn-swipe-wrapper">
                    <div class="txn-swipe-bg left">DELETE</div>
                    <div class="txn-swipe-bg right" style="${t.excluded ? 'background: #3b82f6;' : 'background: #f59e0b;'}">${t.excluded ? 'INCLUDE' : 'EXCLUDE'}</div>
                    <div class="premium-txn ${excludedClass}" 
                         data-txn-id="${t.id}" 
                         data-merchant="${mapped.name.replace(/'/g, "\\'")}" 
                         data-amount="${amount}"
                         data-date="${t.date}"
                         data-manual-amount="${t.manualAmount !== undefined ? t.manualAmount : ''}"
                         data-category="${mapped.category}"
                         data-manual-budget-category="${t.manualBudgetCategory || ''}"
                         data-note="${noteSafe}"
                         data-excluded="${t.excluded || false}"
                         data-refund="${t.refund || false}"
                         data-reimbursed="${t.reimbursed || false}"
                         data-type="${t.type || 'debit'}"> <!-- [ADDED: 2026-07-01] Type attribute for balance comparison checks -->
                        <div class="icon-box ${mapped.catClass}">
                            <i class="material-icons">${mapped.icon}</i>
                            ${logoHTML}
                        </div>
                        <div class="txn-details">
                            <div class="txn-merch" style="${displayTitleColor}">${displayName}${refundChip}${reimbursedChip}${paymentChip}</div>
                            <div class="txn-sub">
                                <span>${shortDate}</span> • <span>${displayCategoryName(mapped.category)}</span>${budgetDotHTML}
                            </div>
                            <!-- (2026-07-30) Only render fuel chip badge when pricePerLiter is explicitly defined; prev: 84.7 fallback -->
                            ${(() => {
                                let fuelChip = '';
                                const pplVal = parseFloat(t.pricePerLiter);
                                if (!isNaN(pplVal) && pplVal > 0 && Math.abs(Number(amount)) > 0) {
                                    const ppl = pplVal.toFixed(1);
                                    const liters = (Math.abs(Number(amount)) / pplVal).toFixed(1);
                                    fuelChip = `<span class="vehicle-fuel-chip-badge"><span class="fuel-chip-ppl">₱${ppl}/L</span><span class="fuel-chip-dot">&bull;</span><span class="fuel-chip-liters">${liters}L</span></span>`;
                                }
                                const noteColor = getTxnNoteColor(mapped.category, isRefund, isReimbursed);
                                const noteWidthStyle = fuelChip ? 'max-width: 65px; flex-shrink: 0;' : 'max-width: 175px; flex-shrink: 1;';
                                return (displayNote || fuelChip) ? `<div class="txn-note" style="color: ${noteColor}; font-size: 11px; margin-top:2px; display: flex; align-items: center; justify-content: flex-start; flex-wrap: nowrap; gap: 3px;"><span style="${noteWidthStyle} overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; vertical-align: middle;">${displayNote}</span>${fuelChip}</div>` : '';
                            })()}
                        </div>
                        <div class="txn-right">
                            <div class="txn-amount privacy-mask ${Math.abs(amount) >= 1000 ? 'large' : ''}" style="${displayAmtColor}" data-raw="${(!isIncome && !isRefund && !isReimbursed && window.currentAccount !== 'atome') ? '-' : ''}₱${Math.abs(amount).toLocaleString(undefined, {minimumFractionDigits:2})}">
                                ${isHidden ? '******' : ((!isIncome && !isRefund && !isReimbursed && window.currentAccount !== 'atome') ? '-' : '') + '₱' + Math.abs(amount).toLocaleString(undefined, {minimumFractionDigits:2})}
                            </div>
                        </div>
                    </div>
                </div>`;
        });
        
        content.innerHTML = repairTextArtifacts(contentHTML);
        header.onclick = () => {
            const isNowCollapsed = content.classList.toggle('collapsed');
            header.classList.toggle('collapsed', isNowCollapsed);
            localStorage.setItem(`accordion_${month}`, isNowCollapsed ? 'collapsed' : 'expanded');
        };
        
        accordion.appendChild(header);
        accordion.appendChild(content);
        fragment.appendChild(accordion);
    });
    
    container.innerHTML = '';
    container.appendChild(fragment);

    // (2026-07-13) Lazy-load older months via IntersectionObserver; prev: rendered 4 months eagerly
    const effectiveLimit = window.historyLimit || 2;
    if (entries.length > effectiveLimit) {
        const loadMoreWrap = document.createElement('div');
        loadMoreWrap.style.cssText = 'padding: 10px 0 40px; text-align: center;';
        const btn = document.createElement('button');
        btn.className = 'load-more-btn';
        btn.style.cssText = 'display: inline-flex; align-items: center; justify-content: center; gap: 8px; color: #000; font-weight: 800; font-size: 11px; letter-spacing: 0.5px; text-transform: uppercase; background: #ebf5ff; border: none; border-radius: 25px; padding: 12px 32px; cursor: pointer; transition: all 0.2s; box-shadow: 0 4px 12px rgba(29, 78, 216, 0.08);';
        btn.innerHTML = '<span>Load More</span><i class="material-icons" style="font-size: 20px;">keyboard_arrow_down</i>';

        const triggerLoadMore = () => {
            if (btn.dataset.loading === '1') return;
            btn.dataset.loading = '1';
            btn.innerHTML = '<i class="material-icons spin" style="font-size: 20px;">sync</i>';
            btn.style.opacity = '0.7';
            btn.style.pointerEvents = 'none';
            setTimeout(() => {
                window.historyLimit = effectiveLimit + 2;
                renderHistory(txns);
            }, 60);
        };
        btn.onclick = triggerLoadMore;
        loadMoreWrap.appendChild(btn);
        container.appendChild(loadMoreWrap);

        if ('IntersectionObserver' in window) {
            const io = new IntersectionObserver((obsEntries) => {
                if (obsEntries.some(e => e.isIntersecting)) {
                    io.disconnect();
                    triggerLoadMore();
                }
            }, { rootMargin: '240px 0px' });
            io.observe(loadMoreWrap);
        }
        return;
    }

    // Legacy fallback guard (unreachable when above triggers)
    if (false) {
        const btn = document.createElement('button');
        btn.onclick = () => {
            setTimeout(() => {
                window.historyLimit = (window.historyLimit || 4) + 2;
                renderHistory(window.allTxns);
            }, 400);
        };
        
        btn.onmouseenter = () => { btn.style.background = '#dbeafe'; btn.style.transform = 'translateY(-1px)'; };
        btn.onmouseleave = () => { btn.style.background = '#ebf5ff'; btn.style.transform = 'translateY(0)'; };
        
        loadMoreWrap.appendChild(btn);
        container.appendChild(loadMoreWrap);
    }

    setTimeout(() => {
        if (typeof window.setupLongPressHandlers === 'function') window.setupLongPressHandlers();
        if (typeof window.setupBalanceLongPress === 'function') window.setupBalanceLongPress();
        // (2026-07-13) Re-apply unpaid reimbursement highlight after history render; prev: absent
        if (typeof window.applyUnpaidReimbHighlight === 'function') window.applyUnpaidReimbHighlight();
    }, 50);

    if (isHidden) {
        setTimeout(() => {
            const maskedElements = document.querySelectorAll('.privacy-mask');
            maskedElements.forEach(el => {
                if (!el.dataset.raw) el.dataset.raw = el.innerText;
                el.innerText = '******';
            });
        }, 10);
    }
}

function renderHistoryClean(txns) {
    // (2026-07-13) Prevent Atome duplicates across devices; prev: ID check only
    if (Array.isArray(txns)) {
        const seenIds = new Set();
        const seenAtomeKeys = new Set();
        txns = txns.filter(t => {
            if (!t || !t.id) return Boolean(t);
            if (seenIds.has(t.id)) return false;
            seenIds.add(t.id);
            if (window.currentAccount === 'atome') {
                const isSyncedOrAuto = t.isAutoGenerated || t.duplicatedFromAccount ||
                    (t.note && (t.note.includes('Synced from') || t.note.includes('BPI Sync'))) ||
                    (t.merchant && t.merchant.toUpperCase().includes('ATOME'));
                if (isSyncedOrAuto) {
                    const dStr = t.date ? String(t.date).slice(0, 10) : '';
                    const amt = Math.abs(Number(t.manualAmount !== undefined && t.manualAmount !== null ? t.manualAmount : (t.amount || 0))).toFixed(2);
                    const refMatch = (t.note || '').match(/Ref No:\s*([A-Z0-9]+)/i);
                    const refKey = refMatch ? refMatch[1].trim() : (t.refNumber || (t.duplicatedFrom ? String(t.duplicatedFrom).replace('bpi_', '') : ''));
                    const key = refKey ? `${dStr}_${amt}_${refKey}` : `${dStr}_${amt}`;
                    if (seenAtomeKeys.has(key)) return false;
                    seenAtomeKeys.add(key);
                }
            }
            return true;
        });
    }
    const container = document.getElementById('history-container');
    const fragment = document.createDocumentFragment();
    const isHidden = localStorage.getItem('balance_hidden') === 'true';
    const peso = '\u20B1';
    const bullet = '&bull;';

    if (window.drawTrendChart) window.drawTrendChart(txns);

    const groups = {};
    txns.forEach(t => {
        const d = new Date(t.date);
        if (isNaN(d)) return;
        const key = d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
        if (!groups[key]) groups[key] = { items: [], total: 0 };

        groups[key].items.push(t);
        const mappedSumCheck = getMerchantDisplay(t.merchant, t);
        if (!t.excluded && !t.refund && !t.reimbursed && mappedSumCheck.category !== 'Income') {
            const amt = t.manualAmount !== undefined ? t.manualAmount : (t.amount || 0);
            groups[key].total += amt;
        }
    });

    const entries = Object.entries(groups);
    entries.sort((a, b) => new Date(b[1].items[0].date) - new Date(a[1].items[0].date));

    // (2026-07-13) Render top 2 months first, lazy-load rest on scroll; prev: 4 months
    const visibleEntries = entries.slice(0, window.historyLimit || 2);

    visibleEntries.forEach(([month, data], index) => {
        const accordion = document.createElement('div');
        accordion.className = 'month-accordion';

        const savedState = localStorage.getItem(`accordion_${month}`);
        const isCollapsed = savedState === 'collapsed' || (savedState === null && index !== 0);
        const monthTotalText = `${peso}${data.total.toLocaleString(undefined, { minimumFractionDigits: 2 })}`;

        const header = document.createElement('div');
        header.className = `month-header ${isCollapsed ? 'collapsed' : ''}`;
        header.innerHTML = `
            <span class="month-title">${month}</span>
            <div class="month-header-actions" style="display:flex; align-items:center; gap:12px;"> <!-- COMMENT: 2026-07-01 - Labeled to identify container for month header action elements -->
                <span class="month-total privacy-mask" data-raw="${monthTotalText}">
                    ${isHidden ? '******' : monthTotalText}
                </span>
                <i class="material-icons expand-icon">expand_more</i>
            </div>
        `;

        const content = document.createElement('div');
        content.className = `month-content ${isCollapsed ? 'collapsed' : ''}`;

        let contentHTML = '';
        data.items.forEach(t => {
            const mapped = getMerchantDisplay(t.merchant, t);
            const isIncome = mapped.category === 'Income';
            const isRefund = t.refund || false;
            const isReimbursed = t.reimbursed || false;
            const excludedClass = t.excluded ? 'txn-excluded' : '';

            const d = new Date(t.date);
            const shortDate = d.toLocaleDateString('en-US', { day: '2-digit', month: 'short' });
            const amount = t.manualAmount !== undefined ? t.manualAmount : (t.amount || 0);

            let displayNote = t.note || '';
            if (!displayNote && mapped.category === 'Vehicle') {
                displayNote = amount > 250 ? 'Car Refill' : 'Motor Refill';
            }

            let displayAmtColor = '';
            let displayTitleColor = '';

            if (isIncome) {
                displayAmtColor = 'color: #16a34a;';
                displayTitleColor = 'color: #16a34a;';
            } else if (isRefund || isReimbursed) {
                displayAmtColor = 'color: #f59e0b;';
                displayTitleColor = 'color: #f59e0b;';
            } else if (mapped.category === 'Credit Card Payment') {
                displayAmtColor = 'color: #f59e0b;';
                displayTitleColor = 'color: #f59e0b;';
            } else {
                if (mapped.category === 'Savings') {
                    displayTitleColor = 'color: #16a34a;';
                } else if (Math.abs(amount) >= 1000) {
                    displayAmtColor = 'color: #ef4444;';
                } else if (window.currentAccount === 'bpi') {
                    displayAmtColor = 'color: #991b1b;';
                }
            }

            let displayName = mapped.name;
            if (mapped.category === 'Credit Card Payment') displayName = 'ATOME PAYMENT';

            // (2026-07-13) Add red dot to left side of partial reimbursement badge; prev: on right
            let reimbursedChip = '';
            if (isReimbursed) {
                const origAmt = Math.abs(Number(t.manualAmount !== undefined ? t.manualAmount : (t.amount || 0)));
                const paidAmt = t.reimbursementAmount !== undefined ? Number(t.reimbursementAmount) : origAmt;
                if (t.merchant && t.merchant.toUpperCase().includes('SHOPEE')) {
                    console.log("SHOPEE DEBUG (filtered list):", t.merchant, "origAmt:", origAmt, "paidAmt:", paidAmt, "t.reimbursementAmount:", t.reimbursementAmount);
                }
                // (2026-07-13) Always render red dot on unpaid reimbursement badges automatically; prev: session edit gate
                const showRedDot = (origAmt - paidAmt) > 0.01;
                const redDot = showRedDot ? `<span style="display:inline-block; width:5px; height:5px; border-radius:50%; background:#ef4444; margin-right:4px; vertical-align:middle;"></span>` : '';
                reimbursedChip = `<span class="reimbursed-badge">${redDot}REIMBURSED</span>`;
            }
            const refundChip = isRefund ? `<span class="refund-badge" style="display: inline-block; background: #fef3c7; color: #d97706; font-size: 9px; font-weight: 700; padding: 2px 6px; border-radius: 4px; margin-left: 6px; letter-spacing: 0.3px;">REFUNDED</span>` : '';

            const isPaymentDuplicate = t.duplicatedFromAccount === 'bpi' && window.currentAccount === 'atome' && mapped.name.toUpperCase().includes('ATOME PAYMENT');
            const paymentChip = isPaymentDuplicate ? '<span class="payment-badge" style="display: inline-block; background: #d1fae5; color: #059669; font-size: 9px; font-weight: 700; padding: 2px 6px; border-radius: 4px; margin-left: 6px; letter-spacing: 0.3px;">PAYMENT</span>' : '';

            const logo = detectTxnLogo(mapped.name);
            const logoHTML = logo ? `<div class="brand-badge" style="display: ${shouldShowTxnLogos() ? 'flex' : 'none'}"><img src="${logo}"></div>` : '';
            const budgetDotHTML = getTxnBudgetDotHTML(t, mapped, isIncome, isRefund, isReimbursed);

            const noteSafe = (t.note || '').replace(/"/g, '&quot;');
            const amountPrefix = (!isIncome && !isRefund && !isReimbursed && window.currentAccount !== 'atome') ? '-' : '';
            const amountText = `${amountPrefix}${peso}${Math.abs(amount).toLocaleString(undefined, { minimumFractionDigits: 2 })}`;

            contentHTML += `
                <div class="txn-swipe-wrapper">
                    <div class="txn-swipe-bg left">DELETE</div>
                    <div class="txn-swipe-bg right" style="${t.excluded ? 'background: #3b82f6;' : 'background: #f59e0b;'}">${t.excluded ? 'INCLUDE' : 'EXCLUDE'}</div>
                    <div class="premium-txn ${excludedClass}"
                         data-txn-id="${t.id}"
                         data-merchant="${mapped.name.replace(/'/g, "\\'")}"
                         data-amount="${amount}"
                         data-date="${t.date}"
                         data-manual-amount="${t.manualAmount !== undefined ? t.manualAmount : ''}"
                         data-category="${mapped.category}"
                         data-manual-budget-category="${t.manualBudgetCategory || ''}"
                         data-note="${noteSafe}"
                         data-excluded="${t.excluded || false}"
                         data-refund="${t.refund || false}"
                         data-reimbursed="${t.reimbursed || false}"
                         data-type="${t.type || 'debit'}"> <!-- [ADDED: 2026-07-01] Type attribute for balance comparison checks -->
                        <div class="icon-box ${mapped.catClass}">
                            <i class="material-icons">${mapped.icon}</i>
                            ${logoHTML}
                        </div>
                        <div class="txn-details">
                            <div class="txn-merch" style="${displayTitleColor}">${displayName}${refundChip}${reimbursedChip}${paymentChip}</div>
                            <div class="txn-sub">
                                <span>${shortDate}</span> ${bullet} <span>${displayCategoryName(mapped.category)}</span>${budgetDotHTML}
                            </div>
                            <!-- (2026-07-30) Render fuel chip badge strictly when pricePerLiter is manually inputted; prev: 84.7 fallback -->
                            ${(() => {
                                let fuelChip = '';
                                const ppl = t.pricePerLiter ? parseFloat(t.pricePerLiter) : 0;

                                if (ppl > 0 && Math.abs(Number(amount)) > 0) {
                                    const liters = (Math.abs(Number(amount)) / ppl).toFixed(1);
                                    fuelChip = `<span class="vehicle-fuel-chip-badge"><span class="fuel-chip-ppl">₱${ppl.toFixed(1)}/L</span><span class="fuel-chip-dot">&bull;</span><span class="fuel-chip-liters">${liters}L</span></span>`;
                                }
                                const noteColor = getTxnNoteColor(mapped.category, isRefund, isReimbursed);
                                const noteWidthStyle = fuelChip ? 'max-width: 65px; flex-shrink: 0;' : 'max-width: 175px; flex-shrink: 1;';
                                return (displayNote || fuelChip) ? `<div class="txn-note" style="color: ${noteColor}; font-size: 11px; margin-top:2px; display: flex; align-items: center; justify-content: flex-start; flex-wrap: nowrap; gap: 3px;"><span style="${noteWidthStyle} overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; vertical-align: middle;">${displayNote}</span>${fuelChip}</div>` : '';
                            })()}
                        </div>
                        <div class="txn-right">
                            <div class="txn-amount privacy-mask ${Math.abs(amount) >= 1000 ? 'large' : ''}" style="${displayAmtColor}" data-raw="${amountText}">
                                ${isHidden ? '******' : amountText}
                            </div>
                        </div>
                    </div>
                </div>`;
        });

        content.innerHTML = repairTextArtifacts(contentHTML);
        header.onclick = () => {
            const isNowCollapsed = content.classList.toggle('collapsed');
            header.classList.toggle('collapsed', isNowCollapsed);
            localStorage.setItem(`accordion_${month}`, isNowCollapsed ? 'collapsed' : 'expanded');
        };

        accordion.appendChild(header);
        accordion.appendChild(content);
        fragment.appendChild(accordion);
    });

    container.innerHTML = '';
    container.appendChild(fragment);

    if (entries.length > (window.historyLimit || 4)) {
        const loadMoreWrap = document.createElement('div');
        loadMoreWrap.style.cssText = 'padding: 10px 0 40px; text-align: center;';
        const btn = document.createElement('button');
        btn.className = 'load-more-btn';
        btn.style.cssText = 'display: inline-flex; align-items: center; justify-content: center; gap: 8px; color: #000; font-weight: 800; font-size: 11px; letter-spacing: 0.5px; text-transform: uppercase; background: #ebf5ff; border: none; border-radius: 25px; padding: 12px 32px; cursor: pointer; transition: all 0.2s; box-shadow: 0 4px 12px rgba(29, 78, 216, 0.08);';
        btn.innerHTML = '<span>Load More</span><i class="material-icons" style="font-size: 20px;">keyboard_arrow_down</i>';

        btn.onclick = () => {
            btn.innerHTML = '<i class="material-icons spin" style="font-size: 20px;">sync</i>';
            btn.style.opacity = '0.7';
            btn.style.pointerEvents = 'none';
            setTimeout(() => {
                window.historyLimit = (window.historyLimit || 4) + 2;
                renderHistoryClean(window.allTxns);
            }, 400);
        };

        btn.onmouseenter = () => { btn.style.background = '#dbeafe'; btn.style.transform = 'translateY(-1px)'; };
        btn.onmouseleave = () => { btn.style.background = '#ebf5ff'; btn.style.transform = 'translateY(0)'; };

        loadMoreWrap.appendChild(btn);
        container.appendChild(loadMoreWrap);
    }

    setTimeout(() => {
        if (typeof window.setupLongPressHandlers === 'function') window.setupLongPressHandlers();
        if (typeof window.setupBalanceLongPress === 'function') window.setupBalanceLongPress();
    }, 50);

    if (isHidden) {
        setTimeout(() => {
            const maskedElements = document.querySelectorAll('.privacy-mask');
            maskedElements.forEach(el => {
                if (!el.dataset.raw) el.dataset.raw = el.innerText;
                el.innerText = '******';
            });
        }, 10);
    }

    // Keep the key dashboard widgets alive when the module-based loader renders
    // history through the bridged `window.renderHistory` path.
    if (!window.__suspendBudgetWidgetRefresh && typeof window.updateTripleProgressBar === 'function') {
        try { window.updateTripleProgressBar(); } catch (error) { console.warn('updateTripleProgressBar failed:', error); }
    }
    try { if (typeof window.updateBudgetUI === 'function') window.updateBudgetUI(); } catch (error) { console.warn('updateBudgetUI failed:', error); }
    try { if (typeof window.drawCashFlowChart === 'function') window.drawCashFlowChart(); } catch (error) { console.warn('drawCashFlowChart failed:', error); }
    try { if (typeof window.detectSubscriptions === 'function') window.detectSubscriptions(); } catch (error) { console.warn('detectSubscriptions failed:', error); }
    try { if (typeof window.updateCategoryBudgetsUI === 'function') window.updateCategoryBudgetsUI(); } catch (error) { console.warn('updateCategoryBudgetsUI failed:', error); }
    // (2026-07-13) Render reimbursement allocation widget and apply active highlights; prev: no highlight call
    try { if (typeof window.renderReimbursementWidget === 'function') window.renderReimbursementWidget(); } catch (error) { console.warn('renderReimbursementWidget failed:', error); }
    try { if (typeof window.applyReimbHighlight === 'function') window.applyReimbHighlight(); } catch (error) { console.warn('applyReimbHighlight failed:', error); }
}

// Update Triple Progress Bar
export function updateTripleProgressBar() {
    const user = auth.currentUser;
    const widget = document.getElementById('triple-progress-widget');
    if (!widget) return;
    // (2026-07-13) Auto-unfreeze budget widget if live data or window.allTxns is available; prev: strict freeze lock
    if (Array.isArray(window.allTxns) || window.hasBudgetLiveData) {
        window.__freezeBudgetWidgetUI = false;
        window.__suspendBudgetWidgetRefresh = false;
        window.__preserveBudgetWidgetVisuals = false;
    } else if (window.__freezeBudgetWidgetUI || (window.__suspendBudgetWidgetRefresh && window.__preserveBudgetWidgetVisuals)) {
        widget.style.display = 'block';
        return;
    }
    
    // Always show widget by default (as per user request for instant load)
    widget.style.display = 'block';
    if (typeof window.populateBudgetMonthFilter === 'function') {
        window.populateBudgetMonthFilter();
    }

    const budgetFilterEl = document.getElementById('budget-month-filter');
    const budgetFilterValue = budgetFilterEl
        ? budgetFilterEl.value
        : (document.getElementById('chart-filter')?.value || 'this_month');
    const monthContext = getDashboardMonthContext(budgetFilterValue);
    const filterVal = monthContext.filterValue;

    let needsTotal = 0;
    let wantsTotal = 0;
    let savingsTotal = 0;
    let savingsSpent = 0; // [NEW: 2026-04-03] Track budget "theft" from savings
    let todayNeeds = 0;
    let todayWants = 0;
    let wantsCategoryMap = {};

    // --- INSTANT LOAD CACHE ---
    const cacheKey = `budget_widget_cache_${user?.uid || 'guest'}_${monthContext.monthKey}`;
    const cachedDataStr = localStorage.getItem(cacheKey);
    let parsedCache = null;
    try { if (cachedDataStr) parsedCache = JSON.parse(cachedDataStr); } catch (e) { }

    // DATA READINESS (Modified 2026-03-27: Wait for ALL sources to prevent flicker)
    const isMultiWallet = !!window.walletTxns;
    const isCurrentAccountBucketSeparate = Boolean(
        isMultiWallet
        && window.currentAccount
        // (2026-09-16) Add maribank as shared bucket; prev: only atome/bpi
        && !['atome', 'bpi', 'maribank', 'budget_manual'].includes(window.currentAccount)
    );
    const atomeReady = isMultiWallet ? (window.walletTxns.atome !== undefined) : (window.allTxns !== null);
    const bpiReady = isMultiWallet ? (window.walletTxns.bpi !== undefined) : (window.allTxns !== null);
    // (2026-09-16) MariBank readiness guard; prev: absent
    const maribankReady = isMultiWallet ? (window.walletTxns.maribank !== undefined) : true;
    const currentReady = isCurrentAccountBucketSeparate
        ? (Array.isArray(window.allTxns) || Boolean(window.__preserveBudgetWidgetVisuals))
        : true;
    const manualReady = (window.budgetManualTxns !== undefined);

    const hasLiveTxnSources = Array.isArray(window.allTxns)
        || (window.walletTxns && typeof window.walletTxns === 'object' && Object.values(window.walletTxns).some((txns) => Array.isArray(txns)))
        || Array.isArray(window.budgetManualTxns);

    // (2026-07-13) Fix budget bars TDZ and unlock reveal; prev: ref before init
    const isAggregatedReady = (window.hasBudgetLiveData && atomeReady && bpiReady && maribankReady && manualReady && currentReady)
        || (hasLiveTxnSources && (window.hasCompletedPreload || !window.isInitialLoading || window.hasBudgetLiveData))
        || (hasLiveTxnSources && atomeReady && bpiReady && maribankReady && manualReady && currentReady);
    
    // Safety Fallback: Allow cache rendering if live takes > 2.5s
    if (!window.budgetLoadStartTime) {
        window.budgetLoadStartTime = Date.now();
        // Modified 2026-03-27: Fail-safe trigger to ensure reveal even if data is stagnant
        setTimeout(() => {
            if (window.debouncedUpdateBudget) window.debouncedUpdateBudget();
        }, 2600);
    }
    const isTimeoutFallback = (Date.now() - window.budgetLoadStartTime > 2500);
    const preserveVisuals = Boolean(window.__preserveBudgetWidgetVisuals);
    const budgetProfile = typeof window.getMonthlyBudgetProfile === 'function'
        ? window.getMonthlyBudgetProfile(window.safeToSpendConfig || {}, monthContext.monthKey)
        : null;

    if (preserveVisuals && !hasLiveTxnSources && !isTimeoutFallback) {
        widget.style.display = 'block';
        return;
    }
    if (preserveVisuals && (hasLiveTxnSources || isTimeoutFallback)) {
        window.__preserveBudgetWidgetVisuals = false;
    }

    const canUseLiveNeeds = hasLiveTxnSources; 
    const canUseLiveWants = hasLiveTxnSources; 
    const canUseLiveSavings = hasLiveTxnSources;

    if (hasLiveTxnSources) {
        // Live aggregation
        const now = monthContext.referenceDate;
        const currentFilter = monthContext.filterValue;
        const seenTxnKeys = new Set();

        const aggregateFrom = (txns, sourceAccount) => {
            (Array.isArray(txns) ? txns : []).forEach((t) => {
                if (!t || typeof t !== 'object') return;
                const txnKey = `${sourceAccount || 'source'}:${t.id || t._id || t.date || t.merchant || t.name || ''}`;
                if (seenTxnKeys.has(txnKey)) return;
                seenTxnKeys.add(txnKey);

                if (t.excluded || t.reimbursed || t.refund) return;
                if (window.checkPeriod && !window.checkPeriod(t, currentFilter, 0, now)) return;

                const display = getMerchantDisplay(t.name || t.merchant, t);
                const allocations = getTxnBudgetAllocations(t, display);
                
                // Track today's specific velocity
                const isToday = window.checkPeriod && window.checkPeriod(t, 'today', 0, now);

                allocations.forEach(({ bucket, amount }) => {
                    if (bucket === 'needs') {
                        needsTotal += amount;
                        if (isToday) todayNeeds += amount;
                        return;
                    }

                    if (bucket === 'wants') {
                        wantsTotal += amount;
                        if (isToday) todayWants += amount;
                        const wantsKey = t.budgetSplit ? 'Split Wants' : (display?.category || 'Wants');
                        wantsCategoryMap[wantsKey] = (wantsCategoryMap[wantsKey] || 0) + amount;
                        return;
                    }

                    // (2026-07-13) Classify savings steals as spent; prev: checked atome only
                    if (bucket === 'savings') {
                        const sourceAcc = t.account || sourceAccount;
                        const cat = normalizeBudgetCategoryLabel(display?.category || t.manualCategory || t.category || '');
                        const name = String(t.name || t.merchant || '').toLowerCase();
                        const isWithdrawal = name.includes('withdraw');
                        const isActualSaved = (cat === 'savings' || cat === 'investments') && !isWithdrawal && sourceAcc !== 'atome' && !t.budgetSplit?.savings;
                        if (!isActualSaved) {
                            savingsSpent += amount;
                        } else {
                            savingsTotal += amount;
                        }
                    }
                });
            });
        };

        if (window.walletTxns && typeof window.walletTxns === 'object') {
            Object.entries(window.walletTxns).forEach(([account, txns]) => {
                aggregateFrom(txns, account);
            });
        }

        if (isCurrentAccountBucketSeparate || !window.walletTxns) {
            aggregateFrom(window.allTxns || [], window.currentAccount || 'current');
        }

        aggregateFrom(window.budgetManualTxns || [], 'budget_manual');
    }

    // FALLBACK TO CACHE FOR SPECIFIC CATEGORIES (Modified 2026-03-27)
    // If a category source isn't ready, use its cached value instead of 0
    if (parsedCache && !hasLiveTxnSources) {
        if (!canUseLiveNeeds) needsTotal = parsedCache.needs || 0;
        if (!canUseLiveWants) wantsTotal = parsedCache.wants || 0;
        if (!canUseLiveSavings) {
            savingsTotal = parsedCache.savings || 0;
            savingsSpent = parsedCache.savingsSpent || 0;
        }
    }
    // --------------------------

    // Salary Target & Rules from LocalStorage (single declaration)
    const salaryTarget = parseFloat(
        budgetProfile?.budgetSalaryTarget ?? localStorage.getItem('monthly_salary_target') ?? '17600'
    );
    // (2026-07-13) Preserve custom budget rule and weights; prev: default fallback
    const savedRule = localStorage.getItem('budget_rule');
    const budgetRule = (savedRule === 'custom' || budgetProfile?.budgetRule === 'custom')
        ? 'custom'
        : (budgetProfile?.budgetRule || savedRule || '50/30/20');

    let weights = { needs: 0.50, wants: 0.30, savings: 0.20 };
    if (budgetRule === '40/30/30') {
        weights = { needs: 0.40, wants: 0.30, savings: 0.30 };
    } else if (budgetRule === '50/20/30') {
        weights = { needs: 0.50, wants: 0.20, savings: 0.30 };
    } else if (budgetRule === 'custom') {
        const customWeights = budgetProfile?.customRuleWeights || {};
        weights = {
            needs: (parseInt(customWeights.needs ?? localStorage.getItem('custom_rule_needs')) || 50) / 100,
            wants: (parseInt(customWeights.wants ?? localStorage.getItem('custom_rule_wants')) || 30) / 100,
            savings: (parseInt(customWeights.savings ?? localStorage.getItem('custom_rule_savings')) || 20) / 100
        };
    }

    const now = monthContext.referenceDate;
    
    // (2026-07-13) Update triple-month-display subtitle for all filters; prev: month/year only
    const monthDisplay = document.getElementById('triple-month-display');
    if (monthDisplay) {
        const shortMonths = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
        const fullMonths = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
        const curMonthName = fullMonths[now.getMonth()];
        const curYear = now.getFullYear();

        let labelText = `${curMonthName} ${curYear}`;

        if (monthContext.filterValue === 'last_3_months') {
            const startM = new Date(now.getFullYear(), now.getMonth() - 2, 1);
            labelText = `${shortMonths[startM.getMonth()]} - ${shortMonths[now.getMonth()]} ${now.getFullYear()}`;
        } else if (monthContext.filterValue === 'last_6_months') {
            const startM = new Date(now.getFullYear(), now.getMonth() - 5, 1);
            labelText = `${shortMonths[startM.getMonth()]} - ${shortMonths[now.getMonth()]} ${now.getFullYear()}`;
        } else if (monthContext.filterValue === 'this_year') {
            labelText = `JAN - ${shortMonths[now.getMonth()]} ${now.getFullYear()}`;
        } else if (monthContext.filterValue === 'all_time') {
            labelText = `ALL TIME`;
        } else if (monthContext.filterValue === 'last_7_days') {
            labelText = `LAST 7 DAYS`;
        } else if (monthContext.filterValue === 'today') {
            labelText = `TODAY`;
        } else if (monthContext.filterValue === 'this_week' || monthContext.filterValue === 'last_week') {
            labelText = monthContext.filterValue === 'this_week' ? `THIS WEEK` : `LAST WEEK`;
        } else if (monthContext.filterValue === 'first_15') {
            labelText = `${curMonthName} 1-15`;
        } else if (monthContext.filterValue === 'last_15') {
            labelText = `${curMonthName} 16-END`;
        } else if (isExplicitYearMonthFilter(monthContext.filterValue)) {
            labelText = monthContext.labelUpper;
        }

        monthDisplay.innerText = labelText;
    }

    // (2026-07-13) Add scalingFactor 3 for last_3_months filter; prev: defaulted to 1.0
    let scalingFactor = 1.0;
    if (monthContext.filterValue === 'today') scalingFactor = 1 / 31;
    else if (monthContext.filterValue === 'this_week' || monthContext.filterValue === 'last_week' || monthContext.filterValue === 'last_7_days') scalingFactor = 7 / 31;
    else if (monthContext.filterValue === 'first_15' || monthContext.filterValue === 'last_15') scalingFactor = 15 / 31;
    else if (monthContext.filterValue === 'last_3_months') scalingFactor = 3.0;
    else if (monthContext.filterValue === 'last_6_months') scalingFactor = 6.0;
    else if (monthContext.filterValue === 'this_year' || monthContext.filterValue === 'all_time') scalingFactor = 12.0;

    const needsLimit = salaryTarget * weights.needs * scalingFactor;
    const wantsLimit = salaryTarget * weights.wants * scalingFactor;
    const savingsLimit = salaryTarget * weights.savings * scalingFactor;

    const needsPct = Math.min((needsTotal / needsLimit) * 100, 100);
    const wantsPct = (wantsTotal / wantsLimit) * 100;
    
    // [REFINED: 2026-04-03] Savings Dual-Segment Logic
    const savingsAccumPct = Math.min((savingsTotal / savingsLimit) * 100, 100);
    const savingsSpentPct = Math.min((savingsSpent / savingsLimit) * 100, 100);
    const totalSavingsPct = Math.min(((savingsTotal + savingsSpent) / savingsLimit) * 100, 100);

        const isHidden = localStorage.getItem('balance_hidden') === 'true';
        const isRemainingMode = localStorage.getItem('budget_stats_mode') === 'remaining';
        
        // (2026-07-13) Always enable readiness display to prevent permanent skeleton preloader lock; prev: gated readiness
        const needsReadyToDisplay = true;
        const wantsReadyToDisplay = true;
        const savingsReadyToDisplay = true;
        const allReadyToDisplay = true;

        window.lastBudgetNotificationSnapshot = {
            uid: user?.uid || null,
            filterVal,
            monthKey: monthContext.monthKey,
            liveReady: isAggregatedReady,
            generatedAtMs: Date.now(),
            needsReadyToDisplay,
            wantsReadyToDisplay,
            savingsReadyToDisplay,
            needsTotal,
            wantsTotal,
            savingsThresholdTotal: savingsTotal + savingsSpent,
            needsPct,
            wantsPct,
            savingsPct: totalSavingsPct,
            needsLimit,
            wantsLimit,
            savingsLimit,
            todayNeeds,
            todayWants,
            fullNeedsLimit: salaryTarget * weights.needs,
            fullWantsLimit: salaryTarget * weights.wants
        };

        const budgetNotifUid = user?.uid || localStorage.getItem('wallet_last_uid');
        const canRunBudgetNotifications = Boolean(
            budgetNotifUid
            && filterVal === 'this_month'
            && window.NotificationsEngine
            && isAggregatedReady
        );

        if (allReadyToDisplay && filterVal === 'this_month' && !canRunBudgetNotifications) {
            persistBudgetProgress(budgetNotifUid || null, getBudgetProgressMonthKey(), filterVal, {
                needs: needsPct,
                wants: wantsPct,
                savings: totalSavingsPct
            }).catch(err => console.warn('Budget progress save failed:', err));
        }

        // Fire threshold notifications per category as soon as that visible total is ready.
        if (canRunBudgetNotifications) {
            const uid = budgetNotifUid;
            if (allReadyToDisplay) {
                syncBudgetThresholdTransitionNotifications(uid, {
                    ...window.lastBudgetNotificationSnapshot,
                    uid
                }).catch(err => console.warn('Budget threshold transition sync failed:', err));
            }

            const fullWantsLimit = salaryTarget * weights.wants;
            const fullNeedsLimit = salaryTarget * weights.needs;
            if (wantsReadyToDisplay && Number.isFinite(fullWantsLimit) && fullWantsLimit > 0) {
                window.NotificationsEngine.checkVelocity(uid, 'Wants', todayWants, fullWantsLimit);
            }
            if (needsReadyToDisplay && Number.isFinite(fullNeedsLimit) && fullNeedsLimit > 0) {
                window.NotificationsEngine.checkVelocity(uid, 'Needs', todayNeeds, fullNeedsLimit);
            }
        }

        const peso = '\u20B1';
        const triggerFadeIn = (el) => {
            if (!el) return;
            el.classList.remove('fade-in-load');
            void el.offsetWidth;
            el.classList.add('fade-in-load');
            window.clearTimeout(el._fadeInLoadTimer);
            el._fadeInLoadTimer = window.setTimeout(() => {
                el.classList.remove('fade-in-load');
            }, 420);
        };
        const formatStat = (current, limit) => {
            const formatInt = (num) => Math.floor(num).toLocaleString('en-US');

            if (isRemainingMode) {
                const left = Math.max(0, limit - current);
                const leftStr = `${peso}${formatDec(left)} LEFT`;
                return { raw: leftStr, display: isHidden ? `****** LEFT` : leftStr };
            } else {
                const raw = `${peso}${formatInt(current)} / ${peso}${formatInt(limit)}`;
                // [FIX 2026-07-01] Show only ****** when hidden in spent/total mode
                return { raw, display: isHidden ? `******` : raw };
            }
        };

        const needsEl = document.getElementById('needs-stats');
        const needsPctEl = document.getElementById('needs-pct');
        if (needsEl) {
            // (2026-07-30) Wait for atomic readiness (isAggregatedReady) before revealing stats; prev: hasLiveTxnSources
            const shouldReveal = (isAggregatedReady || isTimeoutFallback) && allReadyToDisplay; // Unified Gate
            
            if (shouldReveal) {
                const needsHadSkeleton = needsEl.classList.contains('skeleton');
                needsEl.classList.remove('skeleton');
                if (needsHadSkeleton) triggerFadeIn(needsEl);
                if (needsPctEl) {
                    const needsPctWasHidden = needsPctEl.style.visibility !== 'visible';
                    needsPctEl.innerText = `${Math.round((needsTotal / (needsLimit || 1)) * 100)}%`;
                    needsPctEl.style.opacity = '1';
                    needsPctEl.style.visibility = 'visible';
                    if (needsPctWasHidden) triggerFadeIn(needsPctEl);
                }
                if (needsReadyToDisplay) {
                    const diff = needsLimit - needsTotal;
                    const label = diff < 0 ? 'OVER' : 'LEFT'; 
                    const absDiff = Math.abs(Math.round(diff)); 

                    const statsVal = isRemainingMode ? 
                        (diff < 0 ? `${peso}-${absDiff.toLocaleString()} ${label}` : `${peso}${absDiff.toLocaleString()} ${label}`) :
                        `${peso}${Math.floor(needsTotal).toLocaleString()} / ${peso}${Math.floor(needsLimit).toLocaleString()}`;
                    // [FIX 2026-07-01] Show only ****** when hidden in spent/total mode
                    needsEl.innerText = isHidden ? (isRemainingMode ? `****** ${label}` : `******`) : statsVal;
                    needsEl.dataset.raw = statsVal;
                }
            } else {
                needsEl.classList.add('skeleton');
                if (needsPctEl) {
                    needsPctEl.style.opacity = '0';
                    needsPctEl.style.visibility = 'hidden';
                }
            }
        }
        // --- Needs Bar Render ---
        const needsBar = document.getElementById('needs-bar');
        if (needsBar) {
            const bg = needsBar.closest('.progress-bar-bg');
            // (2026-07-30) Bars only reveal when FULLY aggregated (isAggregatedReady) OR timeout fallback; prev: hasLiveTxnSources
            const shouldReveal = isAggregatedReady || isTimeoutFallback;

            if (bg && shouldReveal && needsReadyToDisplay) {
                // (2026-07-30) Remove shimmer on reveal; prev: no shimmer class
                needsBar.classList.remove('progress-bar-fill--loading');
                if (bg.classList.contains('skeleton')) {
                    bg.classList.remove('skeleton');
                    triggerFadeIn(bg);
                    needsBar.style.width = '0%';
                    setTimeout(() => {
                        needsBar.style.width = `${needsPct}%`;
                    }, 150); 
                } else {
                    needsBar.style.width = `${needsPct}%`;
                }
            } else if (!shouldReveal) {
                // (2026-07-30) Apply shimmer while loading; prev: just width 0%
                if (bg) bg.classList.add('skeleton');
                needsBar.classList.add('progress-bar-fill--loading');
                needsBar.style.width = '';
            }
        }

        const wantsEl = document.getElementById('wants-stats');
        const wantsPctEl = document.getElementById('wants-pct');
        if (wantsEl) {
            // (2026-07-30) Wait for atomic readiness (isAggregatedReady) before revealing stats; prev: hasLiveTxnSources
            const shouldReveal = (isAggregatedReady || isTimeoutFallback) && allReadyToDisplay;

            if (shouldReveal) {
                const wantsHadSkeleton = wantsEl.classList.contains('skeleton');
                wantsEl.classList.remove('skeleton');
                if (wantsHadSkeleton) triggerFadeIn(wantsEl);
                if (wantsPctEl) {
                    const wantsPctWasHidden = wantsPctEl.style.visibility !== 'visible';
                    wantsPctEl.innerText = `${Math.round((wantsTotal / (wantsLimit || 1)) * 100)}%`;
                    wantsPctEl.style.opacity = '1';
                    wantsPctEl.style.visibility = 'visible';
                    if (wantsPctWasHidden) triggerFadeIn(wantsPctEl);
                }
                if (wantsReadyToDisplay) {
                    const diff = wantsLimit - wantsTotal;
                    const label = diff < 0 ? 'OVER' : 'LEFT'; 
                    const absDiff = Math.abs(Math.round(diff));

                    const statsVal = isRemainingMode ?
                        (diff < 0 ? `${peso}-${absDiff.toLocaleString()} ${label}` : `${peso}${absDiff.toLocaleString()} ${label}`) :
                        `${peso}${Math.floor(wantsTotal).toLocaleString()} / ${peso}${Math.floor(wantsLimit).toLocaleString()}`;
                    // [FIX 2026-07-01] Show only ****** when hidden in spent/total mode
                    wantsEl.innerText = isHidden ? (isRemainingMode ? `****** ${label}` : `******`) : statsVal;
                    wantsEl.dataset.raw = statsVal;
                }
            } else {
                wantsEl.classList.add('skeleton');
                if (wantsPctEl) {
                    wantsPctEl.style.opacity = '0';
                    wantsPctEl.style.visibility = 'hidden';
                }
            }
        }
        // --- Wants Bar Render ---
        const wantsBar = document.getElementById('wants-bar');
        if (wantsBar) {
            const bg = wantsBar.closest('.progress-bar-bg');
            // (2026-07-30) Bars only reveal when FULLY aggregated (isAggregatedReady) OR timeout fallback; prev: hasLiveTxnSources
            const shouldReveal = isAggregatedReady || isTimeoutFallback;

            if (bg && shouldReveal && wantsReadyToDisplay) {
                // (2026-07-30) Remove shimmer on reveal; prev: no shimmer class
                wantsBar.classList.remove('progress-bar-fill--loading');
                if (bg.classList.contains('skeleton')) {
                    bg.classList.remove('skeleton');
                    triggerFadeIn(bg);
                    wantsBar.style.width = '0%';
                    setTimeout(() => {
                        wantsBar.style.width = `${Math.min(wantsPct, 100)}%`;
                    }, 300); 
                } else {
                    wantsBar.style.width = `${Math.min(wantsPct, 100)}%`;
                }
            } else if (!shouldReveal) {
                // (2026-07-30) Apply shimmer while loading; prev: just width 0%
                if (bg) bg.classList.add('skeleton');
                wantsBar.classList.add('progress-bar-fill--loading');
                wantsBar.style.width = '';
            }
            
    // Wants uses the updated gold tone as the base color
    let wantsColor = '#ED9326';
            if (wantsPct >= 70) {
                const ratio = Math.min((wantsPct - 70) / 30, 1);
                const h = 16 - (16 * ratio);
                const s = 100 - (16 * ratio);
                const l = 56 + (4 * ratio);
                wantsColor = `hsl(${h}, ${s}%, ${l}%)`;
            }
            wantsBar.style.backgroundColor = wantsColor;
            wantsBar.style.boxShadow = `0 0 12px ${wantsColor}44`;
        }
        
        const wantsOver = Math.max(0, wantsTotal - wantsLimit);
        const wantsMsg = document.getElementById('wants-depleted-msg');
        if (wantsMsg) {
            // Modified 2026-03-27: Gate message with Unified Reveal (Atomic Readiness)
            // (2026-07-30) Also gate behind isAggregatedReady to block false early notifications
            const shouldReveal = (hasLiveTxnSources || isTimeoutFallback) && allReadyToDisplay && isAggregatedReady;
            if (shouldReveal) {
                if (wantsPct >= 100) {
                    wantsMsg.style.display = 'flex';
                    wantsMsg.className = 'overspending-msg critical';
                    wantsMsg.innerHTML = `<i class="material-icons" style="font-size: 16px; margin-right: 6px;">error_outline</i>
                                        <span>Wants depleted! Excess spent: ${peso}${wantsOver.toLocaleString()}</span>`;
                } else if (wantsPct >= 80) {
                    // SUGGESTION LOGIC (Modified 2026-03-27)
                    wantsMsg.style.display = 'flex';
                    wantsMsg.className = 'overspending-msg warning';
                    
                    // Find top category to suggest cutting
                    let topCat = "luxuries";
                    let maxVal = 0;
                    for (const [cat, val] of Object.entries(wantsCategoryMap)) {
                        if (val > maxVal) { maxVal = val; topCat = cat; }
                    }
                    
                    wantsMsg.innerHTML = `<i class="material-icons" style="font-size: 16px; margin-right: 6px;">lightbulb_outline</i>
                                        <span>Wants almost depleted! Consider cutting down on <b>${topCat}</b>.</span>`;
                } else {
                    wantsMsg.style.display = 'none';
                }
            } else {
                wantsMsg.style.display = 'none'; // Hide message if not ready
            }
        }

        const savingsEl = document.getElementById('savings-stats');
        const savingsPctEl = document.getElementById('savings-pct');
        if (savingsEl) {
            // (2026-07-30) Wait for atomic readiness (isAggregatedReady) before revealing stats; prev: hasLiveTxnSources
            const shouldReveal = (isAggregatedReady || isTimeoutFallback) && allReadyToDisplay; // Unified Gate
            if (shouldReveal) {
                const savingsHadSkeleton = savingsEl.classList.contains('skeleton');
                savingsEl.classList.remove('skeleton');
                if (savingsHadSkeleton) triggerFadeIn(savingsEl);
                // (2026-07-13) Dynamic theme for savings pct badge; prev: static green
                if (savingsPctEl) {
                    const savingsPctWasHidden = savingsPctEl.style.visibility !== 'visible';
                    const combinedPercentage = Math.round(((savingsTotal + savingsSpent) / (savingsLimit || 1)) * 100);
                    savingsPctEl.innerText = `${combinedPercentage}%`;
                    if (savingsSpent > 0 && savingsTotal === 0) {
                        savingsPctEl.style.color = '#468000';
                        savingsPctEl.style.background = 'rgba(70, 128, 0, 0.15)';
                    } else {
                        savingsPctEl.style.color = '#16a34a';
                        savingsPctEl.style.background = 'rgba(22, 163, 74, 0.1)';
                    }
                    savingsPctEl.style.opacity = '1';
                    savingsPctEl.style.visibility = 'visible';
                    if (savingsPctWasHidden) triggerFadeIn(savingsPctEl);
                }
                if (savingsReadyToDisplay) {
                    const combinedSavings = savingsTotal + savingsSpent;
                    const diff = savingsLimit - combinedSavings;
                    const label = diff < 0 ? 'OVER' : 'LEFT'; 
                    const absDiff = Math.abs(Math.round(diff)); 

                    const statsVal = isRemainingMode ? 
                        (diff < 0 ? `${peso}-${absDiff.toLocaleString()} ${label}` : `${peso}${absDiff.toLocaleString()} ${label}`) :
                        `${peso}${Math.floor(combinedSavings).toLocaleString()} / ${peso}${Math.floor(savingsLimit).toLocaleString()}`;
                    // [FIX 2026-07-01] Show only ****** when hidden in spent/total mode
                    savingsEl.innerText = isHidden ? (isRemainingMode ? `****** ${label}` : `******`) : statsVal;
                    savingsEl.dataset.raw = statsVal;
                }
            } else {
                savingsEl.classList.add('skeleton');
                if (savingsPctEl) {
                    savingsPctEl.style.opacity = '0';
                    savingsPctEl.style.visibility = 'hidden';
                }
            }
        }
        // --- Savings Bar Render ---
        // [REFINED: Dual-Segment Rendering (Olive First) - 2026-04-03]
        const savingsBar = document.getElementById('savings-bar'); // Green
        const savingsBarSpent = document.getElementById('savings-bar-spent'); // Olive
        if (savingsBar) {
            const bg = savingsBar.closest('.progress-bar-bg');
            // (2026-07-30) Bars only reveal when FULLY aggregated (isAggregatedReady) OR timeout fallback; prev: hasLiveTxnSources
            const shouldReveal = isAggregatedReady || isTimeoutFallback;

            if (bg && shouldReveal && savingsReadyToDisplay) {
                // (2026-07-30) Remove shimmer on reveal; prev: no shimmer class
                savingsBar.classList.remove('progress-bar-fill--loading');
                if (savingsBarSpent) savingsBarSpent.classList.remove('progress-bar-fill--loading');
                if (bg.classList.contains('skeleton')) {
                    bg.classList.remove('skeleton');
                    triggerFadeIn(bg);
                    savingsBar.style.width = '0%';
                    if (savingsBarSpent) savingsBarSpent.style.width = '0%';
                    
                    setTimeout(() => {
                        // Order in HTML: Spent (Olive) then Accumulated (Green)
                        if (savingsBarSpent) {
                            savingsBarSpent.style.width = `${savingsSpentPct}%`;
                        }
                        savingsBar.style.width = `${savingsAccumPct}%`;
                    }, 450); 
                } else {
                    if (savingsBarSpent) {
                        savingsBarSpent.style.width = `${savingsSpentPct}%`;
                    }
                    savingsBar.style.width = `${savingsAccumPct}%`;
                }
            } else if (!shouldReveal) {
                // (2026-07-30) Apply shimmer while loading; prev: just width 0%
                if (bg) bg.classList.add('skeleton');
                savingsBar.classList.add('progress-bar-fill--loading');
                savingsBar.style.width = '';
                if (savingsBarSpent) {
                    savingsBarSpent.style.width = '0%';
                }
            }
        }

        // (2026-07-13) Single tick overlay on progress-bar-bg; prev: dual overlays causing double lines
        const renderBarTicks = (barBgEl, limit) => {
            if (!barBgEl || !limit || limit <= 0) return;
            if (barBgEl.classList.contains('skeleton')) {
                const oldBg = barBgEl.querySelector('.bar-ticks-overlay');
                if (oldBg) oldBg.style.display = 'none';
                return;
            }
            const oldFills = barBgEl.querySelectorAll('.bar-ticks-overlay-fill');
            oldFills.forEach(el => el.remove());

            let overlay = barBgEl.querySelector('.bar-ticks-overlay');
            if (!overlay) {
                overlay = document.createElement('div');
                overlay.className = 'bar-ticks-overlay';
                barBgEl.appendChild(overlay);
            }
            overlay.style.display = '';
            const tickSpacingPct = (1000 / limit) * 100;
            overlay.style.backgroundSize = `${tickSpacingPct}% 100%`;
        };

        // Apply persisted state on every render
        const ticksHidden = localStorage.getItem('budget_bar_ticks_hidden') === '1';
        document.body.classList.toggle('bar-ticks-hidden', ticksHidden);

        // Render ticks on each bar track
        const needsBarEl = document.getElementById('needs-bar');
        const wantsBarEl = document.getElementById('wants-bar');
        const savingsBarEl = document.getElementById('savings-bar');
        if (needsBarEl) renderBarTicks(needsBarEl.closest('.progress-bar-bg'), needsLimit);
        if (wantsBarEl) renderBarTicks(wantsBarEl.closest('.progress-bar-bg'), wantsLimit);
        if (savingsBarEl) renderBarTicks(savingsBarEl.closest('.progress-bar-bg'), savingsLimit);

        const stats = [needsEl, wantsEl, savingsEl];
        stats.forEach((el, idx) => {
            if (el && allReadyToDisplay) {
                const skel = el.querySelector('.skeleton');
                if (skel) skel.remove();
            }
        });

        // Final Summary Calculations (Scaled)
        const totalSpent = needsTotal + wantsTotal + (savingsTotal + savingsSpent); // Gross Monthly Use
        const totalBudget = (needsLimit + wantsLimit + savingsLimit) || 1;
        // [FIXED: 2026-06-27] Calculate overall remaining budget (salary minus total spent) to resolve spending power math mismatch - Antigravity
        const remaining = totalBudget - totalSpent;
        
        const usedPct = (totalSpent / totalBudget) * 100;
        const remainingPct = (remaining / (needsLimit + wantsLimit)) * 100; // Relative to spending buckets

        // [FIXED: 2026-06-27 - Changed coloring thresholds for remaining balance value (triple-remaining-val): green for 3k+, yellow for 1500-3000, red for 1500 and below - Antigravity]
        let statusKey = 'remaining';
        if (remaining <= 1500) {
            statusKey = 'negative';
        } else if (remaining < 3000) {
            statusKey = 'warning';
        } else {
            statusKey = 'remaining';
        }
        
        // [FIXED: 2026-04-05] Visual Fidelity: Restore footer class for background/value coloring
        const footer = document.getElementById('triple-summary-footer');
        if (footer) footer.className = `triple-summary-footer status-${statusKey}`;
        
        const displayVal = remaining; 
        const remainingRaw = remaining < 0 ? 
            `${peso}-${Math.abs(displayVal).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : 
            `${peso}${displayVal.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        const totalSpentText = `${peso}${totalSpent.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        const remainingEl = document.getElementById('triple-remaining-val');
        const remainingLabel = document.getElementById('triple-remaining-label');
        if (remainingLabel) {
            remainingLabel.innerText = isRemainingMode ? 'Available Balance' : 'Total Spent';
        }

        if (remainingEl) {
            // (2026-07-30) Wait for atomic readiness (isAggregatedReady) before revealing footer balance; prev: hasLiveTxnSources
            const shouldReveal = (isAggregatedReady || isTimeoutFallback) && allReadyToDisplay; // Modified 2026-03-27: Combined Reveal Gate
            remainingEl.dataset.raw = remainingRaw;
            remainingEl.className = `triple-summary-value privacy-mask ${statusKey}`;
            remainingEl.style.display = '';
            
            if (shouldReveal) {
                remainingEl.classList.remove('skeleton');
                remainingEl.innerText = isHidden ? '******' : remainingRaw;
            } else {
                // Modified 2026-03-27: Apply skeleton directly to element
                remainingEl.classList.add('skeleton');
                remainingEl.innerText = isHidden ? '******' : remainingRaw;
            }
        }

        // (2026-07-30) Trigger Fuel Tank card widget update in Accounts tab; prev: none
        if (window.AccountsView && typeof window.AccountsView.updateFuelTankWidget === 'function') {
            window.AccountsView.updateFuelTankWidget();
        }

        // --- Fix 2026-03-28: Donut Chart View Logic ---
        const viewMode = localStorage.getItem('budget_view_mode') || 'bars';
        const barsView = document.getElementById('triple-bars-view');
        const donutView = document.getElementById('triple-donut-view');
        const viewIcon = document.getElementById('budget-view-icon');
        
        if (barsView && donutView) {
            if (viewMode === 'donut') {
                barsView.style.display = 'none';
                donutView.style.display = 'flex';
                if (viewIcon) viewIcon.innerText = 'view_sidebar';
                
                // Update Donut Rings
                const updateRing = (id, pct, circum) => {
                    const ring = document.getElementById(id);
                    if (ring) {
                        const offset = circum - (Math.min(pct, 100) / 100 * circum);
                        ring.style.strokeDasharray = `${circum - offset} ${circum}`;
                    }
                };
                
                // [FIXED: 2026-04-05] Visual Sync: Correct Donut Ring variable names and overflow capping
                updateRing('donut-needs', needsPct, 251.2);
                const wantsDonutPct = wantsLimit > 0 ? Math.min((wantsTotal / wantsLimit) * 100, 100) : 0;
                updateRing('donut-wants', wantsDonutPct, 188.4);
                
                // [FIXED: 2026-04-05] Savings Dual-Ring Logic: Render Spent portion and offset the Accumulated portion
                const savingsCircum = 125.6;
                updateRing('donut-savings-spent', savingsSpentPct, savingsCircum);
                const savingsSpentRing = document.getElementById('donut-savings-spent');
                if (savingsSpentRing) {
                    savingsSpentRing.style.opacity = savingsSpentPct > 0.25 ? '1' : '0';
                    savingsSpentRing.style.strokeLinecap = savingsSpentPct > 0.25 ? 'round' : 'butt';
                }
                
                const savingsRing = document.getElementById('donut-savings');
                if (savingsRing) {
                    const offset = -(savingsSpentPct / 100 * savingsCircum);
                    savingsRing.style.strokeDashoffset = offset;
                    const dashLen = (Math.min(savingsAccumPct, 100) / 100 * savingsCircum);
                    savingsRing.style.strokeDasharray = `${dashLen} ${savingsCircum}`;
                    savingsRing.style.opacity = dashLen > 0.25 ? '1' : '0';
                    savingsRing.style.strokeLinecap = dashLen > 0.25 ? 'round' : 'butt';
                }
                
                // Update Center Percentage (Weighted Average of Spending)
                const donutPctEl = document.getElementById('donut-pct');
                if (donutPctEl) {
                    const totalLimit = needsLimit + wantsLimit; 
                    const currentSpent = needsTotal + wantsTotal;
                    const avgPct = totalLimit > 0 ? Math.min((currentSpent / totalLimit) * 100, 100) : 0;
                    donutPctEl.innerText = `${Math.round(avgPct)}%`;
                }
            } else {
                barsView.style.display = 'block';
                donutView.style.display = 'none';
                if (viewIcon) viewIcon.innerText = 'donut_large';
            }
        }

        const usageSub = document.getElementById('triple-usage-sub');
        if (usageSub) {
            const shouldReveal = (hasLiveTxnSources || isTimeoutFallback) && allReadyToDisplay; // Modified 2026-03-27: Combined Reveal Gate
            if (shouldReveal) {
                const usageSubHadSkeleton = usageSub.classList.contains('skeleton');
                usageSub.classList.remove('skeleton');
                const totalBudgetText = `${peso}${totalBudget.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
                usageSub.innerText = isHidden ? '******' : (isRemainingMode ? totalBudgetText : totalSpentText);
                if (usageSubHadSkeleton) triggerFadeIn(usageSub);
            } else {
                // Modified 2026-03-27: Apply skeleton directly to element
                usageSub.classList.add('skeleton');
            }
        }

        // (2026-07-13) Unlock preloader once all accounts loaded into budget, prev 200ms
        if (window.isInitialLoading && (isAggregatedReady || isTimeoutFallback)) {
            if (typeof finishInitialPreload === 'function') finishInitialPreload();
            else if (window.finishInitialPreload) window.finishInitialPreload();
        }
}

// Charting Functions
export function drawPieChart(segments, total, isUpdate = false) {
    const svgGroup = document.getElementById('pieContent');
    const legend = document.getElementById('chart-legend');
    const totalVal = document.getElementById('chart-total-val');
    const totalLabel = document.getElementById('chart-total-label');
    const totalPct = document.getElementById('chart-total-pct');
    
    if (!svgGroup || !legend || !totalVal) return;

    svgGroup.innerHTML = '';
    legend.innerHTML = '';

    const centerX = 120; 
    const centerY = 120;
    const radius = 90; 
    const strokeWidth = 40; 
    const circumference = 2 * Math.PI * radius;
    const peso = '\u20B1';
    const totalFormatted = total > 0 ? `${peso}${Math.round(total).toLocaleString()}` : `${peso}0`;

    // State-based Label Logic
    if (totalLabel && totalVal) {
        if (!window.selectedCategoryName) {
            totalLabel.innerText = 'TOTAL';
            totalVal.innerText = localStorage.getItem('balance_hidden') === 'true' ? '******' : totalFormatted;
            totalVal.dataset.raw = totalFormatted;
            if (totalPct) totalPct.innerText = '';
        } else {
            const seg = segments.find(s => s.name === window.selectedCategoryName);
            if (seg) {
                totalLabel.innerText = seg.name;
                const valText = `${peso}${Math.round(seg.value).toLocaleString()}`;
                totalVal.dataset.raw = valText;
                totalVal.innerText = localStorage.getItem('balance_hidden') === 'true' ? '******' : valText;
                if (totalPct) {
                    const pct = total > 0 ? ((seg.value / total) * 100).toFixed(2) : "0.00";
                    totalPct.innerText = parseFloat(pct) > 0 ? `${pct}%` : '';
                    totalPct.style.color = seg.color || '#10b981';
                }
            } else {
                window.selectedCategoryName = null;
                totalLabel.innerText = 'TOTAL';
                totalVal.innerText = localStorage.getItem('balance_hidden') === 'true' ? '******' : totalFormatted;
                totalVal.dataset.raw = totalFormatted;
                if (totalPct) totalPct.innerText = '';
            }
        }
    }

    if (totalVal) {
        totalVal.innerText = repairTextArtifacts(totalVal.innerText || '');
        totalVal.dataset.raw = repairTextArtifacts(totalVal.dataset.raw || totalVal.innerText || '');
    }

    const bgLayer = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    bgLayer.setAttribute('cx', centerX);
    bgLayer.setAttribute('cy', centerY);
    bgLayer.setAttribute('r', 120);
    bgLayer.setAttribute('fill', 'transparent');
    bgLayer.style.cursor = 'default';
    bgLayer.onclick = () => resetSelection();
    svgGroup.appendChild(bgLayer);

    const isDarkMode = document.body.classList.contains('dark-mode');

    const track = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    track.setAttribute('cx', centerX);
    track.setAttribute('cy', centerY);
    track.setAttribute('r', radius);
    track.setAttribute('fill', 'none');
    track.setAttribute('stroke', isDarkMode ? '#262626' : '#f1f5f9');
    track.setAttribute('stroke-width', strokeWidth);
    svgGroup.appendChild(track);

    const centerBtn = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    centerBtn.setAttribute('cx', centerX);
    centerBtn.setAttribute('cy', centerY);
    centerBtn.setAttribute('r', radius - strokeWidth/2);
    centerBtn.setAttribute('fill', 'transparent');
    centerBtn.style.cursor = 'pointer';
    centerBtn.onclick = (e) => {
        e.stopPropagation();
        resetSelection();
    };
    svgGroup.appendChild(centerBtn);
    
    if (segments.length === 0 || total === 0) {
        legend.innerHTML = `<div style="font-size:12px; color:#94a3b8; font-weight:600; grid-column: span 2; text-align:center;">No data</div>`;
        return;
    }

    let currentAngle = -90;

    function resetSelection() {
        window.selectedCategoryName = null;
        drawPieChart(segments, total, true); 
        if (window.highlightTransactions) window.highlightTransactions(null);
    }

    segments.forEach((seg, index) => {
        const percent = seg.value / total;
        const arcLength = percent * circumference;
        const isSelected = window.selectedCategoryName === seg.name;
        const dimOpacity = window.selectedCategoryName && !isSelected ? 0.2 : 1;
        
        const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        circle.setAttribute('cx', centerX);
        circle.setAttribute('cy', centerY);
        circle.setAttribute('r', radius);
        circle.setAttribute('fill', 'none');
        circle.setAttribute('stroke', seg.color);
        circle.setAttribute('stroke-width', isSelected ? strokeWidth + 6 : strokeWidth);
        if (window.selectedCategoryName && !isSelected) circle.setAttribute('opacity', '0.2');
        
        circle.setAttribute('stroke-dasharray', `${arcLength} ${circumference}`);
        circle.style.opacity = dimOpacity;
        
        /* [FIX 2026-06-26: Subtler glow filter for selected segment (4px, 44 opacity)] */
        const defaultFilter = isSelected ? `brightness(1.02) drop-shadow(0 0 4px ${seg.color}44)` : 'none';
        circle.style.filter = defaultFilter;
        
        /* [FIX 2026-06-26: CSS transform scaling transitions for smooth hover and selection animations] */
        circle.style.transformOrigin = '120px 120px';
        circle.style.transform = `rotate(${currentAngle}deg) scale(${isSelected ? 1.04 : 1})`;
        circle.style.transition = 'stroke-dasharray 0.45s ease-in-out, stroke 0.35s ease, opacity 0.35s ease, filter 0.25s ease, stroke-width 0.35s ease, transform 0.4s cubic-bezier(0.16, 1, 0.3, 1)';
        circle.style.cursor = 'pointer';
        
        const handleInteraction = (e) => {
            if(e) e.stopPropagation();
            window.selectedCategoryName = (window.selectedCategoryName === seg.name) ? null : seg.name;
            drawPieChart(segments, total, true);
            if (window.highlightTransactions) window.highlightTransactions(window.selectedCategoryName, seg.color);
        };

        circle.onclick = handleInteraction;
        
        // Hover Glow & Scale restrictions
        const hoverGlow = seg.color || '#3b82f6';
        circle.onmouseenter = (e) => {
            /* [FIX 2026-06-26: Restrict hover glow and scale: do NOT scale/glow other slices if a slice is already selected] */
            if (!window.selectedCategoryName || isSelected) {
                /* [FIX 2026-06-26: Subtler hover glow (6px, 66 opacity) and scale animation] */
                circle.style.filter = `brightness(1.04) drop-shadow(0 0 6px ${hoverGlow}66)`;
                circle.style.transform = `rotate(${currentAngle}deg) scale(${isSelected ? 1.06 : 1.02})`;
            } else {
                circle.style.filter = 'none';
                circle.style.transform = `rotate(${currentAngle}deg) scale(${isSelected ? 1.04 : 1})`;
            }
        };
        circle.onmouseleave = () => {
            circle.style.filter = defaultFilter;
            /* [FIX 2026-06-26: Restore scale on mouseleave] */
            circle.style.transform = `rotate(${currentAngle}deg) scale(${isSelected ? 1.04 : 1})`;
        };

        svgGroup.appendChild(circle);
        currentAngle += (percent * 360);
        
        const lItem = document.createElement('div');
        lItem.className = `legend-item ${isSelected ? 'active' : ''}`;
        lItem.style.opacity = dimOpacity;
        lItem.innerHTML = `<div class="legend-color" style="background: ${seg.color}"></div><span>${seg.name}</span>`;
        lItem.onclick = handleInteraction;
        legend.appendChild(lItem);
    });
}

export function drawTrendChart(txns) {
    const path = document.getElementById('trendPath');
    const area = document.getElementById('trendArea');
    const totalEl = document.getElementById('trend-period-total');
    if (!path || !area || !Array.isArray(txns)) return;

    // Simplified Trend Chart Implementation
    const dataPoints = new Array(4).fill(0);
    const monthContext = typeof window.getDashboardMonthContext === 'function'
        ? window.getDashboardMonthContext()
        : null;
    const now = monthContext?.referenceDate ? new Date(monthContext.referenceDate) : new Date();
    let periodTotal = 0;
    txns.forEach(t => {
        const d = new Date(t.date);
        if (d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear() && !t.excluded) {
            const week = Math.floor((d.getDate() - 1) / 7);
            if (week >= 0 && week < 4) {
                 const amount = Math.abs(t.manualAmount !== undefined ? t.manualAmount : (t.amount || 0));
                 dataPoints[week] += amount;
                 periodTotal += amount;
            }
        }
    });

    if (totalEl) {
        totalEl.innerText = `PHP ${periodTotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    }

    const max = Math.max(...dataPoints, 500) * 1.2;
    const w = 400, h = 130, padding = 20;
    const chartW = w - (padding * 2);
    const step = chartW / (dataPoints.length - 1 || 1);

    let d = "", areaD = "";
    for (let i = 0; i < dataPoints.length; i++) {
        const x = padding + (i * step);
        const y = h - (dataPoints[i] / max) * h;
        if (i === 0) {
            d += `M ${x} ${y}`;
            areaD += `M ${x} ${h} L ${x} ${y}`;
        } else {
            d += ` L ${x} ${y}`;
            areaD += ` L ${x} ${y}`;
        }
    }
    areaD += ` L ${padding + ((dataPoints.length-1) * step)} ${h} Z`;
    area.setAttribute('d', areaD);
    path.setAttribute('d', d);

    // Add Interactive Data Points
    const pointsContainer = document.getElementById('trendPoints') || document.createElementNS('http://www.w3.org/2000/svg', 'g');
    if (!document.getElementById('trendPoints')) {
        pointsContainer.id = 'trendPoints';
        path.parentNode.appendChild(pointsContainer);
    }
    pointsContainer.innerHTML = '';

    for (let i = 0; i < dataPoints.length; i++) {
        const x = padding + (i * step);
        const y = h - (dataPoints[i] / max) * h;
        
        const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        circle.setAttribute('cx', x);
        circle.setAttribute('cy', y);
        circle.setAttribute('r', '6');
        circle.setAttribute('fill', '#3b82f6');
        circle.setAttribute('stroke', '#fff');
        circle.setAttribute('stroke-width', '2');
        circle.style.cursor = 'pointer';
        circle.style.transition = 'all 0.2s';

        circle.onclick = (e) => {
            e.stopPropagation();
            triggerHaptic('light');
            filterHistoryByWeek(i);
        };
        pointsContainer.appendChild(circle);
    }
    /* [FIX 2026-06-26: Re-apply week highlights on chart redraw] */
    if (typeof window.applyTrendWeekHighlight === 'function') {
        window.applyTrendWeekHighlight(window.selectedTrendWeekIndex);
    }
}

/* [FIX 2026-06-26: Expose filterHistoryByWeek and implement window.applyTrendWeekHighlight for subtle card tinting and labels highlighting] */
function filterHistoryByWeek(weekIndex) {
    window.selectedTrendWeekIndex = window.selectedTrendWeekIndex === weekIndex ? null : weekIndex;
    if (typeof window.applyTrendWeekHighlight === 'function') {
        window.applyTrendWeekHighlight(window.selectedTrendWeekIndex);
    }
}
window.filterHistoryByWeek = filterHistoryByWeek;

window.applyTrendWeekHighlight = function(selectedWeekIndex = null) {
    const cards = document.querySelectorAll('.premium-txn[data-date]');
    const hasSelection = Number.isInteger(selectedWeekIndex) && selectedWeekIndex >= 0;

    const monthContext = typeof window.getDashboardMonthContext === 'function' ? window.getDashboardMonthContext() : null;
    const now = monthContext?.referenceDate ? new Date(monthContext.referenceDate) : new Date();

    cards.forEach((card) => {
        /* [FIX 2026-06-26: Parse date string using component splitting to remain immune to timezone boundary shifts] */
        const dateParts = card.dataset.date.split('-');
        const year = parseInt(dateParts[0], 10);
        const month = parseInt(dateParts[1], 10) - 1; // 0-indexed
        const day = parseInt(dateParts[2], 10);

        const matchesMonth = month === now.getMonth() && year === now.getFullYear();

        /* [FIX 2026-06-26: Aligns calculation of week indices with the main dashboard's drawTrendChart grid algorithm] */
        const firstDay = new Date(year, month, 1);
        const week = Math.ceil((day + firstDay.getDay()) / 7) - 1;

        const isMatch = hasSelection && matchesMonth && week === selectedWeekIndex;
        card.classList.toggle('week-highlight', isMatch);
        const txnRight = card.querySelector('.txn-right');
        if (isMatch) {
            /* [FIX 2026-06-27: Shortened week badge from 'Week X' to 'WX' compact format for cleaner UI - Antigravity] */
            const badgeVal = 'W' + (selectedWeekIndex + 1);
            card.dataset.weekBadge = badgeVal;
            if (txnRight) txnRight.dataset.weekBadge = badgeVal;
        } else {
            delete card.dataset.weekBadge;
            if (txnRight) delete txnRight.dataset.weekBadge;
        }
    });

    // Highlight the selected week label on the trend chart
    const labels = document.querySelectorAll('.trend-label');
    labels.forEach((lbl, idx) => {
        const isMatch = hasSelection && idx === selectedWeekIndex;
        lbl.classList.toggle('active', isMatch);
        if (isMatch) {
            lbl.style.color = window.currentThemeTrend || '#3b82f6';
            lbl.style.fontWeight = '900';
            lbl.style.transform = 'scale(1.08)';
            lbl.style.transition = 'all 0.2s ease';
        } else {
            lbl.style.color = '';
            lbl.style.fontWeight = '';
            lbl.style.transform = '';
        }
    });

    // [FIX 2026-06-26: Retain the black/default theme trend color on the primary line chart stroke, instead of making the entire line blue]
    const path = document.getElementById('trendPath');
    if (path) {
        const trendColor = window.currentThemeTrend || '#3b82f6';
        path.setAttribute('stroke', trendColor);
    }

// (2026-07-13) Gentle slow smooth scroll animation helper; prev: default fast scrollIntoView
function slowSmoothScrollTo(target, duration = 850) {
    if (!target) return;
    // (2026-07-13) Detect real scrollable container at runtime; prev: assumed window always scrolls
    function getScrollParent(el) {
        while (el && el !== document.body) {
            const style = window.getComputedStyle(el);
            if (/auto|scroll/.test(style.overflow + style.overflowY)) return el;
            el = el.parentElement;
        }
        return document.documentElement;
    }
    const scroller = getScrollParent(target);
    const startY = scroller.scrollTop;
    const targetY = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + startY - 20;
    const diff = targetY - startY;
    let startTime = null;

    function step(currentTime) {
        if (!startTime) startTime = currentTime;
        const progress = Math.min((currentTime - startTime) / duration, 1);
        const ease = progress < 0.5 ? 4 * progress * progress * progress : 1 - Math.pow(-2 * progress + 2, 3) / 2;
        scroller.scrollTop = startY + diff * ease;
        if (progress < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
}

// (2026-07-13) Universal reimbursement category toggle and highlight handler; prev: single unpaid toggle
window.activeReimbFilter = null;
window.toggleReimbHighlight = function(type) {
    if (window.activeReimbFilter === type) {
        window.activeReimbFilter = null;
    } else {
        window.activeReimbFilter = type;
    }

    // Apply high-contrast box highlights immediately for instant feedback
    if (typeof window.applyReimbHighlight === 'function') {
        window.applyReimbHighlight();
    }
    window.isUnpaidHighlightActive = (window.activeReimbFilter === 'unpaid');

    // (2026-07-13) 700ms pause then scroll to #history-container; prev: 1000ms, scrolled to .month-accordion
    if (window.activeReimbFilter) {
        setTimeout(() => {
            const scrollTarget = document.getElementById('history-container');
            // (2026-07-13) Use slowSmoothScrollTo for visible full-page travel; prev: scrollIntoView (too instant)
            if (scrollTarget) {
                slowSmoothScrollTo(scrollTarget, 1500);
            }
        }, 700);
    }
};

window.toggleUnpaidReimbHighlight = function() {
    window.toggleReimbHighlight('unpaid');
};

window.applyReimbHighlight = function() {
    const activeType = window.activeReimbFilter;

    // 1. Highlight selected summary item box
    const summaryItems = document.querySelectorAll('.reimb-summary-item');
    summaryItems.forEach((item) => {
        const itemType = item.dataset.reimbType;
        if (activeType && itemType === activeType) {
            item.classList.add('active-filter');
        } else {
            item.classList.remove('active-filter');
        }
    });

    // 2. Highlight matching transaction cards
    const cards = document.querySelectorAll('.premium-txn');
    cards.forEach((card) => {
        const txnId = card.dataset.txnId || card.dataset.id;
        const txn = window.allTxns ? window.allTxns.find(t => String(t.id) === String(txnId)) : null;

        card.classList.remove('reimb-highlight-cash', 'reimb-highlight-total', 'reimb-highlight-online', 'reimb-highlight-unpaid', 'reimb-highlight-pending', 'reimb-highlight-paid', 'unpaid-highlight');

        const txnRight = card.querySelector('.txn-right');
        if (txnRight) {
            txnRight.removeAttribute('data-unpaid-badge');
            txnRight.removeAttribute('data-reimb-badge');
        }

        if (!activeType || !txn || !txn.reimbursed) return;

        const originalAmt = Math.abs(Number(txn.manualAmount !== undefined ? txn.manualAmount : (txn.amount || 0)));
        const paidAmt = txn.reimbursementAmount !== undefined ? Number(txn.reimbursementAmount) : originalAmt;
        const unpaidAmt = Math.max(0, originalAmt - paidAmt);
        const isOnline = txn.reimbursementType === 'online';

        let matches = false;
        if (activeType === 'total') matches = true;
        else if (activeType === 'cash') matches = (!isOnline);
        else if (activeType === 'online') matches = isOnline;
        else if (activeType === 'unpaid') matches = (unpaidAmt > 0.01);
        else if (activeType === 'pending') matches = (isOnline && unpaidAmt > 0.01);
        else if (activeType === 'paid') matches = (paidAmt > 0.01 && unpaidAmt <= 0.01);

        if (matches) {
            card.classList.add(`reimb-highlight-${activeType}`);
            if (txnRight) {
                // (2026-07-13) Skip reimb-badge for unpaid; data-unpaid-badge handles it; prev: both set = double badge
                if (activeType !== 'unpaid') {
                    txnRight.setAttribute('data-reimb-badge', activeType.toUpperCase());
                }
                if (activeType === 'unpaid') {
                    card.classList.add('unpaid-highlight');
                    txnRight.setAttribute('data-unpaid-badge', 'UNPAID');
                }
            }
        }
    });
};

window.applyUnpaidReimbHighlight = window.applyReimbHighlight;

    /* [FIX 2026-06-26: Removed the vertical highlight column/rect (the 'square') and any highlight dot from the SVG. Instead, dynamically overlay a secondary blue curve path segment ('trend-highlight-segment') on top of the black line chart corresponding to the selected week's segments.] */
    const svg = document.getElementById('trendChart');
    if (svg) {
        // Remove previous highlight elements
        const oldHighlightRect = document.getElementById('trend-week-highlight');
        if (oldHighlightRect) oldHighlightRect.remove();
        
        const oldHighlightDot = document.getElementById('trend-highlight-dot');
        if (oldHighlightDot) oldHighlightDot.remove();
        
        const oldHighlightSegment = document.getElementById('trend-highlight-segment');
        if (oldHighlightSegment) oldHighlightSegment.remove();

        if (hasSelection && svg.dataset.points) {
            try {
                const points = JSON.parse(svg.dataset.points);
                const max = Number(svg.dataset.max || 500);
                const step = Number(svg.dataset.step || 0);
                const padding = Number(svg.dataset.padding || 20);
                const h = Number(svg.dataset.h || 130);

                let d = "";
                // Segment leading to selectedWeekIndex (if index > 0)
                if (selectedWeekIndex > 0 && selectedWeekIndex < points.length) {
                    const x_prev = padding + ((selectedWeekIndex - 1) * step);
                    const y_prev = h - (points[selectedWeekIndex - 1] / max) * h;
                    const x_curr = padding + (selectedWeekIndex * step);
                    const y_curr = h - (points[selectedWeekIndex] / max) * h;
                    const cp1x = x_prev + (x_curr - x_prev) / 2;
                    d += `M ${x_prev} ${y_prev} C ${cp1x} ${y_prev}, ${cp1x} ${y_curr}, ${x_curr} ${y_curr} `;
                }
                // Segment leaving selectedWeekIndex (if index < points.length - 1)
                if (selectedWeekIndex < points.length - 1) {
                    const x_curr = padding + (selectedWeekIndex * step);
                    const y_curr = h - (points[selectedWeekIndex] / max) * h;
                    const x_next = padding + ((selectedWeekIndex + 1) * step);
                    const y_next = h - (points[selectedWeekIndex + 1] / max) * h;
                    const cp1x = x_curr + (x_next - x_curr) / 2;
                    d += `M ${x_curr} ${y_curr} C ${cp1x} ${y_curr}, ${cp1x} ${y_next}, ${x_next} ${y_next} `;
                }

                if (d) {
                    /* [FIX 2026-06-27: Added class name to trend highlight path element for standard targetability under the user global rule - Antigravity] */
                    const highlightPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                    highlightPath.id = 'trend-highlight-segment';
                    highlightPath.classList.add('trend-highlight-segment-line'); // class name added for easy styling/targeting
                    highlightPath.setAttribute('d', d);
                    highlightPath.setAttribute('fill', 'none');
                    highlightPath.setAttribute('stroke', '#3b82f6');
                    /* [FIX 2026-06-27: Kept highlight segment stroke-width at 4 for visible blue line overlay - Antigravity] */
                    highlightPath.setAttribute('stroke-width', '4');
                    highlightPath.setAttribute('stroke-linecap', 'round');
                    highlightPath.style.pointerEvents = 'none';
                    highlightPath.style.transition = 'stroke 0.2s ease';
                    
                    // Insert before the dots group (so it sits on top of the main path but below any hover tooltips/guides)
                    const dotsGroup = document.getElementById('trendDots');
                    if (dotsGroup) {
                        svg.insertBefore(highlightPath, dotsGroup);
                    } else {
                        svg.appendChild(highlightPath);
                    }
                }
            } catch (e) {
                console.warn('Error rendering trend highlight segment:', e);
            }
        }
    }
};

// Insight and AI Summary
export async function updateAISummary(txns, force = false) {
    const boxEl = document.getElementById('ai-insight-box');
    const toggleEl = document.getElementById('summary-toggle');
    const summaryEl = document.getElementById('ai-summary-text') || document.getElementById('ai-summary-container');
    if (!summaryEl) return;
    const formatAISummaryHTML = (text) => {
        if (!text) return '';
        return text
            .replace(/(^|<br><br>)(Recommendation:)/gi, '$1<strong>$2</strong>')
            .replace(/(^|<br><br>)(Tip:)/gi, '$1<strong>$2</strong>')
            .replace(/(^|>|<br><br>)([^<]+?) is your leading expense/gi, '$1<strong>$2</strong> is your leading expense')
            .replace(/(?:₱|PHP)\s?[\d,]+(?:\.\d+)?/g, '<strong>$&</strong>')
            .replace(/\b\d+(?:\.\d+)?%/g, '<strong>$&</strong>')
            .replace(/\b(leading expense|track to spend|by month-end|daily average|save you|major budget driver)\b/gi, '<span class="ai-summary-highlight">$1</span>');
    };

    if (boxEl) {
        boxEl.style.display = 'block';
        boxEl.classList.remove('collapsed');
    }
    if (toggleEl) toggleEl.classList.remove('collapsed');
    localStorage.removeItem('wallet_ai_box_hidden');

    if (!Array.isArray(txns) || txns.length === 0) {
        summaryEl.innerText = 'AI insights will appear here after this month has enough spending data.';
        return;
    }
    
    const cacheKey = `ai_summary_${window.currentAccount}_${new Date().getMonth()}`;
    const cached = localStorage.getItem(cacheKey);
    if (!force && cached) {
        summaryEl.innerHTML = formatAIAnalysisHTML(cached);
        return;
    }

    const backoffUntil = localStorage.getItem('ai_ratelimit_backoff');
    if (backoffUntil && Date.now() < parseInt(backoffUntil)) {
        const localText = LocalAI.analyze(txns);
        const badgeColor = '#64748b';
        summaryEl.innerHTML = `<span style="font-size: 8px; font-weight: 800; text-transform: uppercase; color: ${badgeColor}; border: 1px solid ${badgeColor}; padding: 1px 3px; border-radius: 3px; margin-right: 6px; vertical-align: middle; display: inline-flex; align-items: center; letter-spacing: 0.5px;">Edge AI</span>${formatAIAnalysisHTML(localText)}`;
        return;
    }

    summaryEl.innerText = 'Analyzing your spending patterns...';
    
    const fetchInsights = async () => {
        const recentTxns = txns.slice(0, 50).map(t => ({
            merchant: t.merchant,
            amount: t.manualAmount || t.amount,
            category: getMerchantDisplay(t.merchant, t).category,
            date: t.date
        }));

        const prompt = `Quickly analyze these transactions: ${JSON.stringify(recentTxns)}. 
Provide a short, forward-looking financial insight (2 sentences) in BASIC ENGLISH. Focus on FORECASTING and future spending predictions (e.g., "At this rate, you will spend X by month-end"). Predict how much can be saved if spending in their top category is reduced by 20%. Put them in ONE PARAGRAPH.

Do not add blank lines. Keep Recommendation and Tip in a tight flow:
Recommendation: Concrete action to cut costs next month.
Tip: Predictive savings tip specific to the top merchant or category (e.g., if fuel/Seaoil, suggest promo days; if shopping, suggest loyalty points; if services/subs, suggest auditing).

Use plain text only. Do NOT use markdown, bold text, bullets, or asterisks. Do NOT line break between sentences. Only use line breaks for Recommendation and Tip. Avoid spaces before periods or commas.`;
        const preferredEngine = localStorage.getItem('ai_preferred_model') || 'auto';

        // --- TRY OPENAI ---
        if (preferredEngine === 'auto' || preferredEngine === 'ChatGPT') {
            try {
                const openAIResponse = await fetch('https://api.openai.com/v1/chat/completions', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${CONFIG.OPENAI_API_KEY}`
                    },
                    body: JSON.stringify({
                        model: CONFIG.OPENAI_MODEL,
                        messages: [{ role: 'user', content: prompt }],
                        max_tokens: 150
                    })
                });
                const openAIData = await openAIResponse.json();
                if (openAIData.choices?.[0]?.message?.content) {
                    return { text: openAIData.choices[0].message.content.trim(), engine: 'ChatGPT' };
                }
                if (preferredEngine === 'ChatGPT') throw new Error('OpenAI unavailable');
            } catch (err) { 
                console.error('OpenAI Error:', err);
                if (preferredEngine === 'ChatGPT') throw err;
            }
        }

        // --- TRY GEMINI ---
        if (preferredEngine === 'auto' || preferredEngine === 'Gemini') {
            try {
                const geminiResponse = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${CONFIG.MODEL}:generateContent?key=${CONFIG.GEMINI_API_KEY}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
                });

                const geminiData = await geminiResponse.json();
                if (geminiData.candidates?.[0]?.content?.parts?.[0]?.text) {
                    return { text: geminiData.candidates[0].content.parts[0].text.trim(), engine: 'Gemini' };
                }
                if (geminiData.error?.status === 'RESOURCE_EXHAUSTED' || geminiData.error?.code === 429) {
                    localStorage.setItem('ai_ratelimit_backoff', Date.now() + 15 * 60 * 1000);
                }
                if (preferredEngine === 'Gemini') throw new Error('Gemini unavailable');
            } catch (err) { 
                console.error('Gemini Error:', err);
                if (preferredEngine === 'Gemini') throw err;
            }
        }

        // --- FALLBACK ---
        const { LocalAI } = await import('./local-ai.js');
        return { text: LocalAI.analyze(txns), engine: 'Edge AI' };
    };

    try {
        let { text, engine } = await fetchInsights();
        const badgeColor = engine === 'ChatGPT' ? '#10a37f' : (engine === 'Gemini' ? '#3b82f6' : '#64748b');
        summaryEl.innerHTML = `<span style="font-size: 8px; font-weight: 800; text-transform: uppercase; color: ${badgeColor}; border: 1px solid ${badgeColor}; padding: 1px 3px; border-radius: 3px; margin-right: 6px; vertical-align: middle; display: inline-flex; align-items: center; letter-spacing: 0.5px;">${engine}</span>${formatAIAnalysisHTML(text)}`;
        localStorage.setItem(cacheKey, cleanAIText(text));
    } catch (err) {
        console.error("Master AI Error:", err);
        summaryEl.innerText = 'Restoring AI insights. Please sync your transactions to refresh analysis.';
    }
}


// Budget UI
export async function updateCategoryBudgetsUI() {
    const widget = document.getElementById('cat-budget-widget');
    const listContainer = document.getElementById('cat-budget-list');
    const account = window.currentAccount;
    const uid = auth.currentUser?.uid;

    if (!uid || !widget || !listContainer) return;

    const visibleAccounts = ['atome', 'bpi', 'default_wallet'];
    if (!visibleAccounts.includes(account)) {
        widget.style.display = 'none';
        return;
    }
    widget.style.display = 'block';

    const budgetRef = doc(db, "users", uid, "config", `budgets_${account}`);
    const docSnap = await getDoc(budgetRef).catch(() => null);
    let budgets = (docSnap && docSnap.exists()) ? docSnap.data().categories : null;

    if (!budgets) {
        listContainer.innerHTML = '<div style="text-align:center; padding:30px 20px; color:#94a3b8; font-size:12px;">No limits set.</div>';
        return;
    }

    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth();

    const itemsHTML = Object.entries(budgets).map(([cat, limit]) => {
        let spent = 0;
        if (window.allTxns) {
            window.allTxns.forEach(t => {
                const d = new Date(t.date);
                if (d.getFullYear() === year && d.getMonth() === month && !t.excluded) {
                    const mapped = getMerchantDisplay(t.merchant, t);
                    if (mapped.category === cat) {
                        spent += Math.abs(t.manualAmount !== undefined ? t.manualAmount : (t.amount || 0));
                    }
                }
            });
        }
        
        const pct = limit > 0 ? Math.min((spent / limit) * 100, 100) : 0;

        return `
            <div class="cat-budget-item">
                <div class="cat-budget-label"><span>${displayCategoryName(cat)}</span> <span>₱${Math.round(spent).toLocaleString()} / ₱${limit.toLocaleString()}</span></div>
                <div class="cat-budget-bar-wrap"><div class="cat-budget-bar" style="width: ${pct}%; background: ${pct > 90 ? '#ef4444' : '#3b82f6'};"></div></div>
            </div>
        `;
    }).join('');
    listContainer.innerHTML = itemsHTML;
}

// Profile UI Management
export function updateProfileUI(user) {
    const dropdown = document.getElementById('profile-dropdown');
    if (!dropdown) return;

    // Greeting Name Skeleton
    const nameEl = document.getElementById('user-display-name');
    if (!user && nameEl) {
        nameEl.innerHTML = '<div class="skeleton skeleton-text" style="width: 80px; height: 18px; margin-top: 4px;"></div>';
        return;
    }

    if (user.isAnonymous) {
        dropdown.innerHTML = `
            <div class="dropdown-header">Guest Session</div>
            <div class="dropdown-item" onclick="toggleDarkMode()">
                <i class="material-icons" id="theme-icon">dark_mode</i>
                <span id="theme-text">Dark Mode</span>
            </div>
            <div class="dropdown-item" onclick="window.toggleWidgetDarkMode()">
                <i class="material-icons" id="widget-dark-mode-icon">brightness_4</i>
                <span id="widget-dark-mode-text">Widget Dark Mode</span>
            </div>
            <div class="dropdown-item" onclick="handleAuthClick()">
                <i class="material-icons">cloud_upload</i>
                <span>Sign in with Google</span>
            </div>
            <div class="dropdown-item" onclick="openMerchantLogosModal()">
                <i class="material-icons">storefront</i>
                <span>Merchant Logos</span>
            </div>
            <div class="dropdown-item" onclick="openTrashModal()">
                <i class="material-icons">delete_outline</i>
                <span>Trash Bin</span>
            </div>
        `;
        const nameEl = document.getElementById('user-display-name');
        if (nameEl) nameEl.innerText = 'Guest';
        const badge = document.getElementById('profile-badge');
        if (badge) badge.classList.remove('has-pic');
    } else {
        // (2026-07-13) Add Trash Bin to profile dropdown; prev: omitted in UI update
        dropdown.innerHTML = `
            <div class="dropdown-header" id="dropdown-user-email">${user.email.toUpperCase()}</div>
            <div class="dropdown-item" onclick="toggleDarkMode()">
                <i class="material-icons" id="dark-mode-icon">dark_mode</i>
                <span id="dark-mode-text">Dark Mode</span>
            </div>
            <div class="dropdown-item" onclick="window.toggleWidgetDarkMode()">
                <i class="material-icons" id="widget-dark-mode-icon">brightness_4</i>
                <span id="widget-dark-mode-text">Widget Dark Mode</span>
            </div>
            <div class="dropdown-item" onclick="handleAuthClick()">
                <i class="material-icons">sync</i>
                <span>Switch Account</span>
            </div>
            <div class="dropdown-item" id="biometric-menu-item" onclick="toggleBiometricSetting()">
                <i class="material-icons">fingerprint</i>
                <span>Biometric Login</span>
                <div class="biometric-status-dot" id="biometric-status-dot"></div>
            </div>
            <div class="dropdown-item" onclick="promptSetPin()">
                <i class="material-icons">lock</i>
                <span>Privacy PIN</span>
            </div>
            <div class="dropdown-item" onclick="openMerchantLogosModal()">
                <i class="material-icons">storefront</i>
                <span>Merchant Logos</span>
            </div>
            <div class="dropdown-item" onclick="openTrashModal()">
                <i class="material-icons">delete_outline</i>
                <span>Trash Bin</span>
            </div>
            <div class="dropdown-item logout" onclick="handleSignout()">
                <i class="material-icons">logout</i>
                <span>Log Out</span>
            </div>
        `;
         
         // Initial status update
         setTimeout(() => { if (typeof window.updateBiometricStatus === 'function') window.updateBiometricStatus(); }, 10);
         
         const parts = user.displayName?.split(' ') || [];
         const firstName = parts.length > 1 ? parts.slice(0, 2).join(' ') : (parts[0] || 'User');
         const nameEl = document.getElementById('user-display-name');
         if (nameEl) nameEl.innerText = firstName;
         localStorage.setItem('user_name', firstName);
         
         if (user.photoURL) {
             const picEl = document.getElementById('user-pic');
             let photoUrl = user.photoURL;
             if (photoUrl.includes('googleusercontent.com') && !photoUrl.includes('s96-c')) {
                 photoUrl = photoUrl.split('=')[0] + '=s96-c';
             }
             if (picEl) {
                 picEl.src = photoUrl;
                 picEl.style.display = 'block';
             }
             const badge = document.getElementById('profile-badge');
             if (badge) badge.classList.add('has-pic');
             localStorage.setItem('user_pic', photoUrl);
         }
    }
}

// Local Mode Nudge
export function handleLocalModeNudge(user) {
    if (window.justLoggedIn) return;
    if (user.isAnonymous) {
         const profileBadge = document.getElementById('profile-badge');
         if (profileBadge) {
             profileBadge.style.border = '2px solid #f59e0b';
             profileBadge.classList.add('local-nudge');
         }
         
         let banner = document.getElementById('local-banner');
         if (!banner) {
             banner = document.createElement('div');
             banner.id = 'local-banner';
             banner.innerHTML = `
                <div style="display:flex; align-items:center; gap:10px;">
                    <i class="material-icons" style="color:#f59e0b; font-size:20px;">cloud_off</i>
                    <span style="font-size:12px; font-weight:800; color:#1e293b; letter-spacing:0.2px;">SYNC YOUR DATA</span>
                </div>
                <button onclick="handleAuthClick()" class="banner-pill-btn">SIGN IN</button>
             `;
             banner.className = 'sticky-banner';
             const viewport = document.getElementById('cardViewport');
             if (viewport) viewport.after(banner);
             else document.body.prepend(banner);
         }
         banner.style.display = 'flex';
    } else {
         const badge = document.getElementById('profile-badge');
         if (badge) {
             badge.style.border = 'none';
             badge.classList.remove('local-nudge');
         }
         const banner = document.getElementById('local-banner');
         if (banner) banner.style.display = 'none';
    }
}

// Adaptive Sync Trigger
export function triggerAdaptiveSync() {
    const isAdmin = auth.currentUser && auth.currentUser.email === 'johnpaulinso123@gmail.com';
    if (!isAdmin || window.isSyncing) return;
    
    if (window.justLoggedIn) {
        console.log('⏭️ Skipping auto-sync: just logged in.');
        return;
    }

    const id = window.currentAccount;
    if (id !== 'atome' && id !== 'bpi') return;

    const token = localStorage.getItem('g_access_token');

    if (token) {
        console.log(`🔄 Auto-syncing ${id} on load (10 emails)...`);
        import('./app-data.js').then(m => {
            if (m.handleScan) {
                setTimeout(() => m.handleScan(10, false), 1500);
            }
        });
    } else {
        console.log(`⏭️ No Gmail token found for ${id}. Use manual Sync to authenticate.`);
    }
}

// Account Switcher Management
export function updateAccountSwitcherUI(accounts) {
    const switcher = document.getElementById('account-switcher');
    if (!switcher) return;
    
    switcher.innerHTML = accounts.map(acc => `
        <div class="sw-slide" data-id="${acc.id}" onclick="switchAccount('${acc.id}')">
            <div class="sw-card" style="background: ${acc.color};">
                <div class="sw-card-label">${acc.type.toUpperCase()}</div>
                <div class="sw-card-name">${acc.name}</div>
            </div>
        </div>
    `).join('');
}

function resolveActiveAccountId(accounts, preferredId = null) {
    const list = Array.isArray(accounts) ? accounts.filter(Boolean) : [];
    if (!list.length) {
        return preferredId || window.currentAccount || localStorage.getItem('wallet_current_account') || 'default_wallet';
    }

    const desired = preferredId || window.currentAccount || localStorage.getItem('wallet_current_account');
    if (desired && list.some(acc => acc.id === desired)) return desired;

    const defaultAcc = list.find(acc => acc.isDefault);
    return defaultAcc ? defaultAcc.id : list[0].id;
}

function ensureActiveBalanceCard(accId) {
    const cards = Array.from(document.querySelectorAll('.balance-card'));
    if (!cards.length) return null;

    const target = cards.find(card => card.dataset.account === accId) || cards[0];
    cards.forEach(card => card.classList.toggle('active', card === target));
    return target;
}

function getBalanceCards() {
    return Array.from(document.querySelectorAll('.balance-card[data-account]'));
}

function getBalanceViewport() {
    return document.getElementById('cardCarouselScroll');
}

function isDesktopWalletLayout() {
    return typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(min-width: 1100px)').matches;
}

function syncWalletDesktopLayout() {
    const container = document.querySelector('#view-wallet .mui-container');
    if (!container) return;

    const layoutOrder = [
        '#safe-spend-widget',
        '#triple-progress-widget',
        '.insight-row',
        '.monthly-summary-card',
        '#offline-queue-card',
        '#chart-section',
        '.trend-card',
        // (2026-07-13) Keep groceries-carts-widget under trend-card; prev: omitted
        '#groceries-carts-widget',
        '.recent-header',
        '.search-container',
        '#loading-spinner',
        '#history-container',
        '#subscription-section',
        '#analytics-section',
        '#cat-budget-widget',
        '.data-mgmt-card',
        '.troubleshoot-card',
        '#admin-controls',
        '#log-container',
        '.footer-credits'
    ];

    const firstMatch = (selector) => container.querySelector(selector);
    const allDataCards = container.querySelectorAll('.data-mgmt-card');
    const elements = {
        safe: firstMatch('#safe-spend-widget'),
        budget: firstMatch('#triple-progress-widget'),
        insights: firstMatch('.insight-row'),
        summary: firstMatch('.monthly-summary-card'),
        offline: firstMatch('#offline-queue-card'),
        chart: firstMatch('#chart-section'),
        trend: firstMatch('.trend-card'),
        recent: firstMatch('.recent-header'),
        search: firstMatch('.search-container'),
        loading: firstMatch('#loading-spinner'),
        history: firstMatch('#history-container'),
        subscription: firstMatch('#subscription-section'),
        analytics: firstMatch('#analytics-section'),
        category: firstMatch('#cat-budget-widget'),
        dataMgmt: allDataCards[0] || null,
        troubleshoot: container.querySelector('.troubleshoot-card'),
        admin: firstMatch('#admin-controls'),
        log: firstMatch('#log-container'),
        footer: firstMatch('.footer-credits')
    };

    let shell = container.querySelector('.wallet-desktop-shell');

    if (!isDesktopWalletLayout()) {
        if (shell) {
            const moveBack = (el) => { if (el) container.appendChild(el); };
            layoutOrder.forEach((selector) => {
                if (selector === '.data-mgmt-card') {
                    moveBack(elements.dataMgmt);
                    return;
                }
                const el = firstMatch(selector);
                moveBack(el);
            });
            shell.remove();
        }
        return;
    }

    if (!shell) {
        shell = document.createElement('div');
        shell.className = 'wallet-desktop-shell';
        shell.innerHTML = `
            <div class="wallet-desktop-main">
                <div class="wallet-desktop-left"></div>
                <div class="wallet-desktop-right"></div>
            </div>
            <div class="wallet-desktop-bottom">
                <div class="wallet-desktop-bottom-main"></div>
                <div class="wallet-desktop-bottom-side"></div>
            </div>
            <div class="wallet-desktop-utility"></div>
        `;
        container.prepend(shell);
    }

    const left = shell.querySelector('.wallet-desktop-left');
    const right = shell.querySelector('.wallet-desktop-right');
    const bottomMain = shell.querySelector('.wallet-desktop-bottom-main');
    const bottomSide = shell.querySelector('.wallet-desktop-bottom-side');
    const utility = shell.querySelector('.wallet-desktop-utility');

    [elements.safe, elements.insights, elements.summary, elements.offline].forEach((el) => { if (el) left.appendChild(el); });
    [elements.budget, elements.chart, elements.trend].forEach((el) => { if (el) right.appendChild(el); });
    [elements.recent, elements.search, elements.loading, elements.history].forEach((el) => { if (el) bottomMain.appendChild(el); });
    [elements.subscription, elements.analytics, elements.category].forEach((el) => { if (el) bottomSide.appendChild(el); });
    [elements.dataMgmt, elements.troubleshoot, elements.admin, elements.log, elements.footer].forEach((el) => { if (el) utility.appendChild(el); });

    const chartSection = elements.chart;
    if (chartSection) {
        const chartContainer = chartSection.querySelector('.chart-container');
        const chartLegend = chartSection.querySelector('#chart-legend');
        let chartCluster = chartSection.querySelector('.chart-desktop-cluster');

        if (isDesktopWalletLayout()) {
            if (chartContainer && chartLegend) {
                if (!chartCluster) {
                    chartCluster = document.createElement('div');
                    chartCluster.className = 'chart-desktop-cluster';
                }
                chartSection.appendChild(chartCluster);
                chartCluster.appendChild(chartContainer);
                chartCluster.appendChild(chartLegend);
            }
        } else if (chartCluster) {
            if (chartContainer) chartSection.appendChild(chartContainer);
            if (chartLegend) chartSection.appendChild(chartLegend);
            chartCluster.remove();
        }
    }
}

function updateBalanceViewportMode(cardCount = getBalanceCards().length) {
    const viewport = getBalanceViewport();
    if (!viewport) return;
    const useStaticRow = isDesktopWalletLayout() && cardCount <= 3;
    viewport.classList.toggle('desktop-static-row', useStaticRow);
    viewport.classList.toggle('desktop-carousel-row', isDesktopWalletLayout() && cardCount > 3);
}

function getCardSnapLeft(card, viewport = getBalanceViewport()) {
    if (!card || !viewport) return 0;
    const rawLeft = card.offsetLeft - ((viewport.clientWidth - card.offsetWidth) / 2);
    const maxLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
    return Math.max(0, Math.min(rawLeft, maxLeft));
}

function getNearestBalanceCard(viewport = getBalanceViewport()) {
    const cards = getBalanceCards();
    if (!viewport || !cards.length) return null;

    const viewportCenter = viewport.scrollLeft + (viewport.clientWidth / 2);
    let closest = cards[0];
    let closestDistance = Number.POSITIVE_INFINITY;

    cards.forEach((card) => {
        const cardCenter = card.offsetLeft + (card.offsetWidth / 2);
        const distance = Math.abs(cardCenter - viewportCenter);
        if (distance < closestDistance) {
            closest = card;
            closestDistance = distance;
        }
    });

    return closest;
}

function getBalanceCardIndex(card, cards = getBalanceCards()) {
    if (!card || !Array.isArray(cards) || !cards.length) return -1;
    return cards.findIndex((entry) => entry === card);
}

function getGestureLimitedBalanceCard(originCard, viewport = getBalanceViewport()) {
    const cards = getBalanceCards();
    const nearestCard = getNearestBalanceCard(viewport);
    if (!originCard || !nearestCard || cards.length < 2) return nearestCard;

    const originIndex = getBalanceCardIndex(originCard, cards);
    const nearestIndex = getBalanceCardIndex(nearestCard, cards);
    if (originIndex === -1 || nearestIndex === -1) return nearestCard;

    const minIndex = Math.max(0, originIndex - 1);
    const maxIndex = Math.min(cards.length - 1, originIndex + 1);
    const clampedIndex = Math.max(minIndex, Math.min(maxIndex, nearestIndex));
    return cards[clampedIndex] || nearestCard;
}

function getSwipeTargetBalanceCard(originCard, viewport = getBalanceViewport(), motion = {}) {
    const cards = getBalanceCards();
    const nearestCard = getNearestBalanceCard(viewport);
    if (!originCard || !nearestCard || cards.length < 2) return nearestCard;

    const originIndex = getBalanceCardIndex(originCard, cards);
    if (originIndex === -1) return nearestCard;

    const travel = Number(motion.travel || 0);
    const hasIntent = Math.abs(travel) >= 18;
    if (hasIntent) {
        const direction = travel > 0 ? 1 : -1;
        const targetIndex = Math.max(0, Math.min(cards.length - 1, originIndex + direction));
        return cards[targetIndex] || nearestCard;
    }

    return getGestureLimitedBalanceCard(originCard, viewport);
}

function holdBudgetWidgetForAccountSwitch() {
    window.__freezeBudgetWidgetUI = true;
    window.__skipBudgetRefreshOnNextChartFilter = true;
    window.__preserveBudgetWidgetVisuals = true;
    window.__suspendBudgetWidgetRefresh = true;
    window.clearTimeout(window.__budgetWidgetAccountSwitchReleaseTimer);
}

function releaseBudgetWidgetAfterAccountSwitch(delay = 260) {
    window.clearTimeout(window.__budgetWidgetAccountSwitchReleaseTimer);
    window.__budgetWidgetAccountSwitchReleaseTimer = window.setTimeout(() => {
        window.__freezeBudgetWidgetUI = false;
        window.__suspendBudgetWidgetRefresh = false;
        window.__skipBudgetRefreshOnNextChartFilter = false;
        window.__preserveBudgetWidgetVisuals = false;
        window.budgetLoadStartTime = Date.now() - 3000;
        if (window.debouncedUpdateBudget) window.debouncedUpdateBudget();
        else if (window.updateTripleProgressBar) window.updateTripleProgressBar();
    }, delay);
}

function syncActiveAccountChrome(accId, accounts = window.walletAccounts || []) {
    if (!accId) return;
    window.currentAccount = accId;
    localStorage.setItem('wallet_current_account', accId);
    ensureActiveBalanceCard(accId);
    updateHeaderIcon(accId);
    applyAccountTheme(accId, accounts);
}

function snapToBalanceCard(card, behavior = 'smooth') {
    const viewport = getBalanceViewport();
    if (!viewport || !card) return;
    if (viewport.classList.contains('desktop-static-row')) return;
    viewport.scrollTo({ left: getCardSnapLeft(card, viewport), behavior });
}

function settleToNearestBalanceCard(behavior = 'smooth', options = {}) {
    const viewport = getBalanceViewport();
    const card = options.originCard
        ? getSwipeTargetBalanceCard(options.originCard, viewport, { travel: options.travel || 0 })
        : getNearestBalanceCard();
    if (!card) return;
    const accountId = card.dataset.account;
    if (!accountId) return;
    snapToBalanceCard(card, behavior);
    syncActiveAccountChrome(accountId, window.walletAccounts || []);
    if (options.skipReload || window.__lastSettledWalletAccount === accountId) return;
    window.__lastSettledWalletAccount = accountId;
    if (viewport) {
        window.clearTimeout(viewport.__walletSwitchTimer);
        const reloadDelay = behavior === 'smooth' ? 140 : 0;
        viewport.__walletSwitchTimer = window.setTimeout(() => {
            switchAccount(accountId, false, true);
        }, reloadDelay);
        return;
    }
    switchAccount(accountId, false, true);
}

function releaseInstantActiveCards(container) {
    if (!container) return;
    window.requestAnimationFrame(() => {
        container.querySelectorAll('.balance-card.instant-active').forEach((card) => {
            card.classList.remove('instant-active');
        });
    });
}

function settleBalanceCards() {
    const viewport = document.getElementById('cardCarouselScroll');
    if (!viewport) return;
    viewport.classList.add('cards-settling');
    window.clearTimeout(viewport._cardsSettlingTimer);
    viewport._cardsSettlingTimer = window.setTimeout(() => {
        viewport.classList.remove('cards-settling');
    }, 320);
}

// Balance Cards Management - updated 2026-03-27 - added shimmer effect - 2026-03-27
export function updateBalanceCardsUI(accounts) {
    const container = document.getElementById('dynamic-balance-cards');
    if (!container) return;
    syncWalletDesktopLayout();

    if (window.accountCardObserver?.disconnect) {
        try { window.accountCardObserver.disconnect(); } catch (e) {}
        window.accountCardObserver = null;
    }

    // (2026-07-13) Avoid redrawing skeleton if already present; prev: caused flicker
    if (!accounts || accounts.length === 0) {
        if (container.querySelector('[data-is-skeleton="true"]')) return;
        container.innerHTML = `
            <div class="balance-card active instant-active atome-card wallet-card-skeleton skeleton-card skeleton-card-atome" data-is-skeleton="true">
                <div class="skeleton-card-inner">
                    <div class="skeleton skeleton-title" style="opacity: 0.4;"></div>
                    <div class="skeleton skeleton-balance" style="opacity: 0.4;"></div>
                    <div class="skeleton skeleton-number" style="margin-top: auto; opacity: 0.4;"></div>
                    <i class="material-icons" style="position: absolute; bottom: 24px; right: 24px; color: rgba(255,255,255,0.08); font-size: 20px;">sync</i>
                </div>
            </div>
        `;
        return;
    }

    const activeAccountId = resolveActiveAccountId(accounts);
    syncActiveAccountChrome(activeAccountId, accounts);
    window.__lastSettledWalletAccount = activeAccountId;
    settleBalanceCards();

    const isHidden = localStorage.getItem('balance_hidden') === 'true';

    // (2026-07-13) Fetch real card last4 from myCards storage; prev: static last4
    let savedMyCards = [];
    try {
        const uid = window.auth?.currentUser?.uid || localStorage.getItem('wallet_last_uid') || 'guest';
        const raw = localStorage.getItem(`my_cards_${uid}`) || localStorage.getItem('my_cards_guest');
        if (raw) savedMyCards = JSON.parse(raw);
    } catch (e) {}

    const getRealLast4ForAcc = (acc) => {
        const match = savedMyCards.find(c => c.issuer && c.issuer.toLowerCase() === acc.id.toLowerCase());
        if (match && match.number) {
            const clean = match.number.replace(/\D/g, '');
            if (clean.length >= 4) return clean.slice(-4);
        }
        return acc.last4 || '0000';
    };

    // (2026-07-13) Support MariBank balance card; prev: Atome + BPI only
    container.innerHTML = accounts.map((acc, index) => {
        const isAtome = acc.id === 'atome';
        const isBPI = acc.id === 'bpi';
        const isMariBank = acc.id === 'maribank';
        const isActiveCard = acc.id === activeAccountId;
        const cardClass = `balance-card ${isActiveCard ? 'active instant-active' : ''} ${isAtome ? 'atome-card' : ''} ${isBPI ? 'bpi-card' : ''} ${isMariBank ? 'maribank-card' : ''}`;
        
        return `
        <div class="${cardClass}" id="${acc.id}Card" data-account="${acc.id}" style="${!isBPI && !isMariBank ? 'background: ' + acc.color + ';' : ''}">
            <div class="card-shimmer" style="animation-delay: ${index * 1.8}s;"></div>
            ${isAtome ? '<div class="card-brand-logo atome-brand-logo">A</div>' : ''}
            ${isBPI ? '<div class="bpi-rays"></div>' : ''}
            <!-- (2026-07-13) Remove logo circle behind sync; prev: M brand circle -->
            
            <div class="card-header-row">
                <!-- card-header-titles: Wrapper for card name label and debit/credit badge (Labeled: 2026-07-03) -->
                <div class="card-header-titles" style="display: flex; align-items: baseline; gap: 6px;">
                    <div class="card-label" style="text-transform: uppercase;">${acc.name}</div>
                    ${(isBPI || isMariBank) ? '<div class="card-type-label" style="text-transform: lowercase; opacity: 0.5;">debit</div>' : ''}
                </div>
                ${acc.id !== 'default_wallet' ? `
                <div class="card-sync-status-chip">
                    <div class="dot syncDot"></div>
                    <span class="status-text syncStatusText">Ready</span>
                </div>
                ` : ''}
            </div>
            
            <!-- card-balance-row: Wrapper for current card balance and the visibility toggle button (Labeled: 2026-07-03) -->
            <div class="card-balance-row" style="display: flex; align-items: center; gap: 8px;">
                 <div class="balance-amount privacy-mask" data-raw="PHP ${acc.balance.toLocaleString(undefined, {minimumFractionDigits:2})}">${isHidden ? '******' : 'PHP ' + acc.balance.toLocaleString(undefined, {minimumFractionDigits:2})}</div>
                 <button onclick="toggleBalanceVisibility(event)" class="visibility-btn" style="background:none; border:none; color:rgba(255,255,255,0.5); cursor:pointer; padding:4px; display:flex; align-items:center;">
                    <i class="material-icons" style="font-size:16px;">visibility</i>
                  </button>
            </div>

            ${isBPI ? `<div id="bpi-remaining-insight" class="privacy-mask" style="font-size: 11px; color: rgba(255,255,255,0.5); margin-top: -8px; margin-bottom: 20px; font-weight: 700; opacity: 1; transition: opacity 0.3s; position: relative; z-index: 2; letter-spacing: 0.3px;">${isHidden ? '******' : 'PHP 0.00 (0.00)'}</div>` : ''}
            
            <div class="card-footer">
                <div class="card-number-box">
                    <div class="card-number-label" style="text-transform: uppercase;">Account Number</div>
                    <div class="card-number" style="letter-spacing: ${isBPI ? '4px' : '2px'}; font-size: ${isBPI ? '14.5px' : '13.5px'};">${isBPI ? ('0099 ' + getRealLast4ForAcc(acc)) : ('•••• •••• •••• ' + getRealLast4ForAcc(acc))}</div>
                </div>
                <!-- card-footer-actions: Wrapper for card sync action and mastercard logo (Labeled: 2026-07-03) -->
                <div class="card-footer-actions" style="display: flex; align-items: center; gap: 12px;">
                    ${(isAtome || isBPI || isMariBank) ? `
                    <button class="sync-icon-btn scan-btn" onclick="handleScan(100, true)" title="Sync Account">
                        <i class="material-icons">sync</i>
                    </button>
                    ` : ''}
                    ${acc.id !== 'default_wallet' ? `
                    <div class="mastercard-circles">
                        <div class="circle circle-1" style="${!isBPI && acc.color !== '#121212' ? 'background: #fff; opacity:0.8;' : ''}"></div>
                        <div class="circle circle-2" style="${!isBPI && acc.color !== '#121212' ? 'background: #fff; opacity:0.4;' : ''}"></div>
                    </div>
                    ` : ''}
                </div>
            </div>
        </div>
        `;
    }).join('');

    container.innerHTML = repairTextArtifacts(container.innerHTML);
    const renderedCards = container.querySelectorAll('.balance-card');
    renderedCards.forEach((card) => {
        const accountId = card.dataset.account;
        const account = accounts.find((item) => item.id === accountId);
        const numberEl = card.querySelector('.card-number');
        if (account && numberEl) {
            const realL4 = getRealLast4ForAcc(account);
            numberEl.textContent = account.id === 'bpi' ? `0099 ${realL4}` : `${maskedAccountNumber}${realL4}`;
        }
    });
    updateBalanceViewportMode(accounts.length);
    renderedCards.forEach((card) => {
        window.requestAnimationFrame(() => triggerSoftFadeInElement(card));
    });
    
    if (window.setupAccountSwitcher) window.setupAccountSwitcher(); // Re-bind observer to new cards
    ensureActiveBalanceCard(activeAccountId);
    scrollToActiveCard(activeAccountId, 'auto');
    releaseInstantActiveCards(container);

    // [FIX 2026-07-03 - Shimmer Trigger on Card Render - Antigravity]
    // Restart or trigger the shimmers when balance cards are re-rendered
    if (typeof window.triggerAllCardShimmers === 'function') {
        window.triggerAllCardShimmers();
    }
}

// Scroll to Active Card
export function scrollToActiveCard(accId, behavior = 'smooth') {
    const card = ensureActiveBalanceCard(accId);
    if (card) {
        snapToBalanceCard(card, behavior);
    }
}

function hydrateAccountViewFromCache(accId) {
    const uid = auth.currentUser?.uid || localStorage.getItem('wallet_last_uid');
    if (!uid || !accId) return false;

    const cacheKey = `wallet_cache_${uid}_${accId}`;
    const cachedData = localStorage.getItem(cacheKey);
    if (!cachedData) return false;

    try {
        const cache = JSON.parse(cachedData);
        if (!Array.isArray(cache.txns) || (Date.now() - cache.timestamp >= 86400000)) return false;

        window.allTxns = cache.txns;
        if (window.renderHistory) window.renderHistory(cache.txns);
        if (window.updateBalanceToThisMonth) window.updateBalanceToThisMonth(cache.txns, accId);
        if (window.updateInsightCards) window.updateInsightCards(cache.txns);
        if (window.renderCalendar) window.renderCalendar(cache.txns);

        const filterEl = document.getElementById('chart-filter');
        if (filterEl) {
            const preferredFilter = getStoredDashboardMonthSelection() || 'this_month';
            if (filterEl.querySelector(`option[value="${preferredFilter}"]`)) {
                filterEl.value = preferredFilter;
            } else {
                filterEl.value = 'this_month';
            }
            window.requestAnimationFrame(() => {
                if (window.filterChart) window.filterChart();
            });
        }
        return true;
    } catch (error) {
        console.warn('hydrateAccountViewFromCache failed', error);
        return false;
    }
}
// Account Switcher Management
export function switchAccount(id, silentRestore = false, forceReload = false) {
    const resolvedId = resolveActiveAccountId(window.walletAccounts, id);
    if (resolvedId === window.currentAccount && !forceReload) return;
    holdBudgetWidgetForAccountSwitch();
    window.currentAccount = resolvedId;
    if (typeof window.lockObserverAccountReload === 'function') {
        window.lockObserverAccountReload(resolvedId);
    }
    localStorage.setItem('wallet_current_account', resolvedId);
    syncActiveAccountChrome(resolvedId, window.walletAccounts || []);
    applyAccountTheme(resolvedId, window.walletAccounts || []);
    updateHeaderIcon(resolvedId);
    window.__lastSettledWalletAccount = resolvedId;
    scrollToActiveCard(resolvedId);
    if (!silentRestore) triggerHaptic('bump');

    // [FIX 2026-07-03 - Shimmer Trigger on Card Change - Antigravity]
    // Trigger shimmer immediately on card switch (in app-ui.js module)
    if (typeof window.triggerAllCardShimmers === 'function') {
        window.triggerAllCardShimmers();
    }
    
    // Toggle Safe to Spend Widget Visibility
    const safeSpendWidget = document.getElementById('safe-spend-widget');
    if (safeSpendWidget) {
        const shouldShowSafeSpend = resolvedId === 'bpi' || isDesktopWalletLayout();
        safeSpendWidget.style.display = shouldShowSafeSpend ? 'block' : 'none';
        if (shouldShowSafeSpend) {
            // (2026-07-13) Restore STS cache before UI update; prev: direct call
            if (typeof window.restoreSafeSpendConfigFromCache === 'function') {
                if (!window.safeToSpendConfig || !window.safeToSpendConfig.obligations?.length) {
                    window.restoreSafeSpendConfigFromCache();
                }
            }
            updateSafeSpendUI();
        }
    }

    // Toggle BPI Scanner Button Visibility
    const bpiScanRow = document.getElementById('bpi-scan-upload-row');
    if (bpiScanRow) {
        bpiScanRow.style.display = (resolvedId === 'bpi') ? 'block' : 'none';
    }

    // Trigger data reload for the new account (cache path inside loadData is the single source of truth)
    import('./app-data.js').then(m => m.loadData({
        preserveBudgetWidget: true,
        preserveViewState: false,
        reason: 'account_switch'
    }));

    if (!silentRestore) {
        scheduleDeferredInboxSyncForAccount(resolvedId);
    }
}

// Theme Management
export function applyAccountTheme(accId, accounts) {
    const acc = accounts.find(a => a.id === accId);
    if (!acc) return;

    // Keep all theme-driven UI (including trend chart color) synced to active account.
    if (typeof applyTheme === 'function') {
        applyTheme(accId);
    }
    
    document.documentElement.style.setProperty('--wallet-card-bg', acc.color);
    document.documentElement.style.setProperty('--dynamic-button-color', acc.color);
    
    ['header-card-bg', 'card-bg'].forEach((id) => {
        const cardBg = document.getElementById(id);
        if (cardBg) cardBg.setAttribute('fill', acc.color);
    });
    
    const label = document.getElementById('wallet-label');
    if (label) label.innerText = acc.name.toUpperCase();
}

// User View Application
export function applyUserView(user) {
    if (!user) return;
    const isBPI = window.currentAccount === 'bpi';
    
    const safeSpendWidget = document.getElementById('safe-spend-widget');
    if (safeSpendWidget) {
        safeSpendWidget.style.display = (isBPI || isDesktopWalletLayout()) ? 'block' : 'none';
    }
}

// Balance and Insight


// Theme Applicator
export function applyTheme(accountOrColor) {
    let primaryColor = '#121212';
    
    if (accountOrColor.startsWith('#')) {
        primaryColor = accountOrColor;
    } else {
        const acc = (window.walletAccounts || []).find(a => a.id === accountOrColor);
        if (acc) primaryColor = acc.color;
    }

    const theme = {
        primary: primaryColor,
        nav: primaryColor,
        trend: primaryColor,
        light: primaryColor + 'cc'
    };
    
    window.currentThemeTrend = theme.trend; 
    
    const fab = document.querySelector('.fab');
    if(fab) {
        fab.style.backgroundColor = theme.primary;
        fab.style.transition = 'background-color 0.4s ease'; 
    }
    
    const activeNav = document.querySelector('.nav-item.active');
    if(activeNav) {
        activeNav.style.color = theme.nav;
        activeNav.style.transition = 'color 0.4s ease';
    }

    const trendPath = document.getElementById('trendPath');
    if(trendPath) {
        trendPath.setAttribute('stroke', theme.trend);
        trendPath.style.transition = 'stroke 0.5s ease';
    }
    
    const trendTotal = document.getElementById('trend-period-total');
    if(trendTotal) {
        trendTotal.style.color = theme.trend;
        trendTotal.style.transition = 'color 0.4s ease';
    }

    const stop1 = document.querySelector('#trendGradient stop[offset="0%"]');
    const stop2 = document.querySelector('#trendGradient stop[offset="100%"]');
    if(stop1) {
        stop1.style.stopColor = theme.trend;
        stop1.setAttribute('stop-color', theme.trend);
    }
    if(stop2) {
        stop2.style.stopColor = theme.trend;
        stop2.setAttribute('stop-color', theme.trend);
    }
    
    const logoIcon = document.getElementById('logo-toggle-icon');
    if(logoIcon && logoIcon.innerText === 'visibility') {
         logoIcon.style.color = theme.trend;
    }
}

// Carousel Swipe Logic
export function setupAccountSwitcher() {
    const viewport = document.getElementById('cardCarouselScroll');
    const cards = getBalanceCards();
    if (!viewport || cards.length === 0) return;
    window.__useModuleWalletSwitcher = true;
    updateBalanceViewportMode(cards.length);
    let hasDragged = false;
    const isStaticDesktopRow = () => viewport.classList.contains('desktop-static-row');
    let isDown = false;
    let startX = 0;
    let startScrollLeft = 0;
    let gestureOriginCard = null;
    let gestureMode = null;
    let lastTouchScrollLeft = 0;

    const bindCardTaps = () => {
        cards.forEach((card) => {
            if (card.dataset.desktopTapBound === 'true') return;
            card.dataset.desktopTapBound = 'true';
            card.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                if (hasDragged) return;
                const accountId = card.dataset.account;
                if (!accountId) return;
                switchAccount(accountId);
            });
        });
    };

    const clearGestureTimers = () => {
        window.clearTimeout(viewport.__walletSettleTimer);
        window.clearTimeout(viewport.__walletSwitchTimer);
    };

    const queueSettle = (behavior = 'smooth', delay = 60) => {
        if (isStaticDesktopRow()) return;
        clearGestureTimers();
        viewport.__walletSettleTimer = window.setTimeout(() => {
            viewport.classList.remove('cards-dragging');
            viewport.style.scrollSnapType = 'x mandatory';
            settleToNearestBalanceCard(behavior, {
                originCard: gestureOriginCard,
                travel: viewport.scrollLeft - startScrollLeft
            });
            gestureOriginCard = null;
            gestureMode = null;
        }, delay);
    };

    if (viewport.__walletAccountSwitcherBound) {
        bindCardTaps();
        if (!isStaticDesktopRow()) {
            settleToNearestBalanceCard('auto', { skipReload: true });
        } else {
            ensureActiveBalanceCard(resolveActiveAccountId(window.walletAccounts, window.currentAccount));
        }
        return;
    }

    viewport.addEventListener('mousedown', (e) => {
        if (isStaticDesktopRow()) return;
        clearGestureTimers();
        isDown = true;
        gestureMode = 'mouse';
        viewport.style.cursor = 'grabbing';
        viewport.style.scrollSnapType = 'none';
        viewport.classList.add('cards-dragging');
        startX = e.pageX - viewport.offsetLeft;
        startScrollLeft = viewport.scrollLeft;
        gestureOriginCard = getNearestBalanceCard(viewport);
        hasDragged = false;
    });

    viewport.addEventListener('mouseleave', () => {
        if (isStaticDesktopRow()) return;
        if (!isDown) return;
        isDown = false;
        viewport.style.cursor = 'grab';
        if (hasDragged) {
            queueSettle('smooth', 32);
        } else {
            gestureOriginCard = null;
            gestureMode = null;
            viewport.classList.remove('cards-dragging');
            viewport.style.scrollSnapType = 'x mandatory';
        }
    });

    viewport.addEventListener('mouseup', () => {
        if (isStaticDesktopRow()) return;
        if (!isDown) return;
        isDown = false;
        viewport.style.cursor = 'grab';
        if (hasDragged) {
            queueSettle('smooth', 32);
        } else {
            gestureOriginCard = null;
            gestureMode = null;
            viewport.classList.remove('cards-dragging');
            viewport.style.scrollSnapType = 'x mandatory';
        }
    });

    viewport.addEventListener('mousemove', (e) => {
        if (isStaticDesktopRow()) return;
        if (!isDown) return;
        e.preventDefault();
        const x = e.pageX - viewport.offsetLeft;
        const walk = (x - startX) * 1.18;
        if (Math.abs(walk) > 2) hasDragged = true;
        viewport.scrollLeft = startScrollLeft - walk;
    });

    viewport.addEventListener('touchstart', (e) => {
        if (isStaticDesktopRow()) return;
        clearGestureTimers();
        startX = e.touches[0].pageX - viewport.offsetLeft;
        startScrollLeft = viewport.scrollLeft;
        lastTouchScrollLeft = viewport.scrollLeft;
        isDown = true;
        gestureMode = 'touch';
        gestureOriginCard = getNearestBalanceCard(viewport);
        hasDragged = false;
        viewport.classList.add('cards-dragging');
    }, { passive: true });

    viewport.addEventListener('touchmove', (e) => {
        if (isStaticDesktopRow()) return;
        if (!isDown) return;
        const x = e.touches[0].pageX - viewport.offsetLeft;
        const delta = Math.abs(x - startX);
        if (delta > 4) hasDragged = true;
    }, { passive: true });

    viewport.addEventListener('touchend', () => {
        if (isStaticDesktopRow()) return;
        isDown = false;
        viewport.style.cursor = 'grab';
        if (hasDragged) {
            queueSettle('smooth', 120);
        } else {
            gestureOriginCard = null;
            gestureMode = null;
            viewport.classList.remove('cards-dragging');
            viewport.style.scrollSnapType = 'x mandatory';
        }
    }, { passive: true });

    viewport.addEventListener('scroll', () => {
        if (isStaticDesktopRow()) return;
        if (gestureMode !== 'touch') return;
        if (Math.abs(viewport.scrollLeft - lastTouchScrollLeft) > 2) {
            hasDragged = true;
        }
        lastTouchScrollLeft = viewport.scrollLeft;
        if (!isDown) {
            queueSettle('smooth', 120);
        }
    }, { passive: true });

    bindCardTaps();

    viewport.__walletAccountSwitcherBound = true;
    if (!isStaticDesktopRow()) {
        const persisted = localStorage.getItem('wallet_current_account') || window.currentAccount;
        if (persisted && cards.some(c => c.dataset.account === persisted)) {
            // FIX DATE: 2026-06-28
            // FIX SPEC: Avoid resetting active account to default on load by scrolling to the persisted choice
            scrollToActiveCard(persisted, 'auto');
        } else {
            settleToNearestBalanceCard('auto', { skipReload: true });
        }
    } else {
        ensureActiveBalanceCard(resolveActiveAccountId(window.walletAccounts, window.currentAccount));
    }
}

if (typeof window !== 'undefined' && !window.__walletDesktopResizeBound) {
    window.__walletDesktopResizeBound = true;
    window.addEventListener('resize', () => {
        syncWalletDesktopLayout();
        updateBalanceViewportMode();
    }, { passive: true });
}

if (typeof document !== 'undefined') {
    const bootWalletDesktopLayout = () => syncWalletDesktopLayout();
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootWalletDesktopLayout, { once: true });
    } else {
        bootWalletDesktopLayout();
    }
}

// (2026-07-13) Set header card orange on MariBank; prev: BPI red or black
export function updateHeaderIcon(account) {
    let color = '#1a1a1a';
    if (account === 'bpi') {
        color = '#8b0000';
    } else if (account === 'maribank') {
        color = '#FF5722';
    } else if (window.walletAccounts) {
        const acc = window.walletAccounts.find(a => a.id === account);
        if (acc && acc.color) color = acc.color;
    }
    ['header-card-bg', 'card-bg'].forEach((id) => {
        const cardBg = document.getElementById(id);
        if (cardBg) cardBg.setAttribute('fill', color);
    });
}

export function updateBalanceToThisMonth(txns, targetAccount) {
    // Modified 2026-04-02: Use ALL transactions for pinpoint accuracy if available, else use current batch
    const sourceTxns = (window.allTxns && window.allTxns.length > 0) ? window.allTxns : txns;
    
    let incomeTotal = 0;
    let expenseTotal = 0;
    const acc = targetAccount || window.currentAccount;

    sourceTxns.forEach(t => {
        // Filter by account if we are using the global pool
        if (targetAccount && t.account && t.account !== targetAccount) return;
        // Basic sync accounts usually don't have account field in txn object if loaded directly, 
        // but loadData ensures window.allTxns is correct for currentAccount.
        
        if (t.excluded || t.refund) return;
        const amt = t.manualAmount !== undefined ? t.manualAmount : (t.amount || 0);
        const mapped = window.getMerchantDisplay ? window.getMerchantDisplay(t.merchant, t) : { category: 'Other' };
        
        if (mapped.category === 'Income') {
            incomeTotal += amt;
        } else {
            expenseTotal += amt;
        }
    });

    const balanceEl = document.querySelector(`.balance-card[data-account="${acc}"] .balance-amount`) || document.getElementById(`${acc}-balance`);
    if (balanceEl) {
        const balance = incomeTotal - expenseTotal;
        const formatted = `PHP ${balance.toLocaleString(undefined, {minimumFractionDigits:2})}`;
        balanceEl.dataset.raw = formatted;
        balanceEl.classList.add('privacy-mask');
        
        const isHidden = localStorage.getItem('balance_hidden') === 'true';
        balanceEl.innerText = isHidden ? '******' : formatted;
        
        if (acc === 'atome') window.atomeBalanceVal = balance;
        if (acc === 'bpi') window.bpiBalanceVal = balance;
        if (window.updateBPIInsight) window.updateBPIInsight();
    }
    // Update insights using the specific view transactions (usually this month)
    updateInsightCards(txns);
}
window.__appUiUpdateBalanceToThisMonth = updateBalanceToThisMonth;

export function updateInsightCards(txns) {
    const dailyAvgEl = document.getElementById('daily-avg-val');
    const bigVal = document.getElementById('biggest-txn-val');
    const summaryTotal = document.getElementById('summary-total');
    const dailyAvgSub = document.getElementById('daily-avg-sub');
    const bigSub = document.getElementById('biggest-txn-sub');
    const summaryChange = document.getElementById('summary-change');
    const summaryTopCat = document.getElementById('summary-top-cat');
    const summaryCount = document.getElementById('summary-txn-count');

    const isHidden = localStorage.getItem('balance_hidden') === 'true';
    const peso = '\u20B1';
    const emDash = '\u2014';
    const arrowUp = '\u2191';
    const arrowDown = '\u2193';

    const setZeroState = () => {
        if (dailyAvgEl) {
            dailyAvgEl.dataset.raw = `${peso}0`;
            dailyAvgEl.textContent = isHidden ? '******' : `${peso}0`;
            triggerSoftFadeInElement(dailyAvgEl);
        }
        if (dailyAvgSub) {
            dailyAvgSub.textContent = 'BASED ON 0 DAYS';
            dailyAvgSub.className = 'insight-sub neutral';
            triggerSoftFadeInElement(dailyAvgSub);
        }
        if (bigVal) {
            bigVal.dataset.raw = `${peso}0`;
            bigVal.textContent = isHidden ? '******' : `${peso}0`;
            triggerSoftFadeInElement(bigVal);
        }
        if (bigSub) {
            bigSub.textContent = emDash;
            triggerSoftFadeInElement(bigSub);
        }
        if (summaryTotal) {
            summaryTotal.dataset.raw = `${peso}0.00`;
            summaryTotal.textContent = isHidden ? '******' : `${peso}0.00`;
            triggerSoftFadeInElement(summaryTotal);
        }
        if (summaryCount) {
            summaryCount.textContent = '0';
            triggerSoftFadeInElement(summaryCount);
        }
        if (summaryChange) {
            summaryChange.textContent = emDash;
            summaryChange.className = 's-value';
            triggerSoftFadeInElement(summaryChange);
        }
        if (summaryTopCat) {
            summaryTopCat.textContent = emDash;
            triggerSoftFadeInElement(summaryTopCat);
        }
        window.thisMonthTxns = [];
    };

    // (2026-07-13) Preloader skeletons for insights and full lock, prev unlocked
    if (window.isInitialLoading && !window.hasCompletedPreload) {
        if (dailyAvgEl && !dailyAvgEl.querySelector('.skeleton')) {
            dailyAvgEl.innerHTML = '<div class="skeleton" style="width: 70px; height: 22px; border-radius: 6px;"></div>';
        }
        if (dailyAvgSub && !dailyAvgSub.querySelector('.skeleton')) {
            dailyAvgSub.innerHTML = '<div class="skeleton" style="width: 90px; height: 12px; border-radius: 4px; margin-top: 4px;"></div>';
        }
        if (bigVal && !bigVal.querySelector('.skeleton')) {
            bigVal.innerHTML = '<div class="skeleton" style="width: 70px; height: 22px; border-radius: 6px;"></div>';
        }
        if (bigSub && !bigSub.querySelector('.skeleton')) {
            bigSub.innerHTML = '<div class="skeleton" style="width: 90px; height: 12px; border-radius: 4px; margin-top: 4px;"></div>';
        }
        if (summaryTotal && !summaryTotal.querySelector('.skeleton')) {
            summaryTotal.innerHTML = '<div class="skeleton" style="width: 60px; height: 16px; border-radius: 4px;"></div>';
        }
        if (summaryChange && !summaryChange.querySelector('.skeleton')) {
            summaryChange.innerHTML = '<div class="skeleton" style="width: 50px; height: 16px; border-radius: 4px;"></div>';
        }
        return;
    }

    // (2026-07-13) Fallback to window.allTxns when txns argument is null to prevent overwriting rendered cards with skeletons; prev: null fallback
    const rawTxns = Array.isArray(txns) ? txns.filter(t => t && typeof t === 'object') : (Array.isArray(window.allTxns) ? window.allTxns.filter(t => t && typeof t === 'object') : null);

    if (!rawTxns) {
        // (2026-07-13) Render zero state instead of leaving skeleton elements; prev: inserted skeleton HTML
        setZeroState();
        return;
    }

    const parseTxnDate = (value) => {
        if (!value) return null;

        let parsed = null;
        if (value instanceof Date) parsed = value;
        else if (typeof value.toDate === 'function') parsed = value.toDate();
        else if (typeof value.toMillis === 'function') parsed = new Date(value.toMillis());
        else if (typeof value.seconds === 'number') parsed = new Date(value.seconds * 1000);
        else if (typeof value === 'number') parsed = new Date(value < 1e12 ? value * 1000 : value);
        else if (typeof value === 'string') {
            parsed = new Date(value);
            if (Number.isNaN(parsed.getTime()) && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
                parsed = new Date(`${value}T12:00:00`);
            }
        } else {
            parsed = new Date(value);
        }

        return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
    };

    const getAmt = (t) => {
        const raw = t.manualAmount !== undefined ? t.manualAmount : (t.amount ?? 0);
        const amount = Number(raw);
        return Number.isFinite(amount) ? Math.abs(amount) : 0;
    };

    try {
        const monthContext = getDashboardMonthContext();
        const now = monthContext.referenceDate;
        const year = monthContext.year;
        const month = monthContext.monthIndex;

        const filterExpenseTxn = (targetYear, targetMonth) => rawTxns.filter((t) => {
            if (!t || t.deleted || t.excluded || t.refund || t.reimbursed) return false;
            const d = parseTxnDate(t.date || t.createdAt);
            if (!d || d.getFullYear() !== targetYear || d.getMonth() !== targetMonth) return false;
            const mapped = window.getMerchantDisplay ? window.getMerchantDisplay(t.merchant, t) : { category: 'Other' };
            return mapped.category !== 'Income';
        });

        const thisMonthTxns = filterExpenseTxn(year, month);
        const lmDate = new Date(monthContext.previousDate.getFullYear(), monthContext.previousDate.getMonth(), 1);
        const lastMonthTxns = filterExpenseTxn(lmDate.getFullYear(), lmDate.getMonth());

        const thisMonthTotal = thisMonthTxns.reduce((sum, t) => sum + getAmt(t), 0);
        const daysInMonth = new Date(year, month + 1, 0).getDate();
        const dailyAvg = daysInMonth > 0 ? thisMonthTotal / daysInMonth : 0;

        if (dailyAvgEl) {
            const formatted = `${peso}${dailyAvg.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
            dailyAvgEl.dataset.raw = formatted;
            dailyAvgEl.textContent = isHidden ? '******' : formatted;
            triggerSoftFadeInElement(dailyAvgEl);
        }

        const lastMonthTotal = lastMonthTxns.reduce((sum, t) => sum + getAmt(t), 0);
        const daysInLM = new Date(lmDate.getFullYear(), lmDate.getMonth() + 1, 0).getDate();
        const lastDailyAvg = daysInLM > 0 ? lastMonthTotal / daysInLM : 0;

        if (dailyAvgSub) {
            if (lastDailyAvg > 0) {
                const pct = ((dailyAvg - lastDailyAvg) / lastDailyAvg) * 100;
                dailyAvgSub.textContent = `${pct > 0 ? arrowUp : arrowDown} ${Math.abs(pct).toFixed(0)}% vs last month`;
                dailyAvgSub.className = `insight-sub ${pct > 0 ? 'up' : 'down'}`;
            } else {
                dailyAvgSub.textContent = monthContext.explicitMonth
                    ? `BASED ON ${monthContext.labelShort}`
                    : `BASED ON ${daysInMonth} DAYS`;
                dailyAvgSub.className = 'insight-sub neutral';
            }
            triggerSoftFadeInElement(dailyAvgSub);
        }

        let biggestAmt = 0;
        let biggestName = emDash;
        thisMonthTxns.forEach((t) => {
            const amt = getAmt(t);
            if (amt > biggestAmt) {
                biggestAmt = amt;
                const mapped = window.getMerchantDisplay ? window.getMerchantDisplay(t.merchant, t) : null;
                biggestName = mapped?.name || t.merchant || t.note || 'Unknown';
            }
        });

        if (bigVal) {
            const formatted = `${peso}${biggestAmt.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
            bigVal.dataset.raw = formatted;
            bigVal.textContent = isHidden ? '******' : formatted;
            triggerSoftFadeInElement(bigVal);
        }
        if (bigSub) {
            bigSub.textContent = String(biggestName || emDash).toUpperCase();
            triggerSoftFadeInElement(bigSub);
        }

        if (summaryTotal) {
            const formatted = `${peso}${thisMonthTotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            summaryTotal.dataset.raw = formatted;
            summaryTotal.textContent = isHidden ? '******' : formatted;
            triggerSoftFadeInElement(summaryTotal);
        }

        // (2026-07-13) Calculate and display monthly summary reimbursements; prev: none
        let totalReimbursed = 0;
        let cashReimbursed = 0;
        let onlineReimbursed = 0;
        let totalReimbCount = 0;
        let cashReimbCount = 0;
        let onlineReimbCount = 0;

        // (2026-07-13) Filter reimbursements by selected period and track transaction counts; prev: hardcoded month, no counts
        const activeValue = monthContext.filterValue;
        rawTxns.forEach((t) => {
            if (!t || t.deleted || t.excluded) return;
            if (!t.reimbursed) return;
            const match = window.checkPeriod ? window.checkPeriod(t, activeValue, 0) : (() => {
                const d = parseTxnDate(t.date || t.createdAt);
                return d && d.getFullYear() === year && d.getMonth() === month;
            })();
            if (!match) return;

            const amt = getAmt(t);
            totalReimbursed += amt;
            totalReimbCount++;
            if (t.reimbursementType === 'online') {
                onlineReimbursed += amt;
                onlineReimbCount++;
            } else {
                cashReimbursed += amt;
                cashReimbCount++;
            }
        });

        const summaryReimbTotalEl = document.getElementById('summary-reimbursed-total');
        const summaryReimbBreakdownEl = document.getElementById('summary-reimbursed-breakdown');
        // (2026-07-22) Populate new cash/online/unpaid elements; prev: breakdown span only
        const summaryReimbCashEl = document.getElementById('summary-reimb-cash');
        const summaryReimbOnlineEl = document.getElementById('summary-reimb-online');
        const summaryReimbUnpaidEl = document.getElementById('summary-reimb-unpaid');

        if (summaryReimbTotalEl) {
            const formatted = `${peso}${totalReimbursed.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            summaryReimbTotalEl.textContent = isHidden ? '******' : formatted;
            triggerSoftFadeInElement(summaryReimbTotalEl);
        }
        if (summaryReimbBreakdownEl) {
            const cashFormatted = `${peso}${cashReimbursed.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
            const onlineFormatted = `${peso}${onlineReimbursed.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
            summaryReimbBreakdownEl.textContent = isHidden ? 'Cash: ****** · Online: ******' : `Cash: ${cashFormatted} · Online: ${onlineFormatted}`;
            triggerSoftFadeInElement(summaryReimbBreakdownEl);
        }
        if (summaryReimbCashEl) {
            summaryReimbCashEl.textContent = isHidden ? '₱******' : `${peso}${cashReimbursed.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            triggerSoftFadeInElement(summaryReimbCashEl);
        }
        if (summaryReimbOnlineEl) {
            summaryReimbOnlineEl.textContent = isHidden ? '₱******' : `${peso}${onlineReimbursed.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            triggerSoftFadeInElement(summaryReimbOnlineEl);
        }
        // (2026-07-13) Populate Unpaid, Pending, and Paid reimbursement summary metrics with transaction counts; prev: unpaid only, no counts
        const summaryReimbPendingEl = document.getElementById('summary-reimb-pending');
        const summaryReimbPaidEl = document.getElementById('summary-reimb-paid');

        let unpaidTotal = 0;
        let pendingTotal = 0;
        let paidTotal = 0;
        let unpaidReimbCount = 0;
        let pendingReimbCount = 0;
        let paidReimbCount = 0;

        rawTxns.forEach((t) => {
            if (!t || t.deleted || t.excluded || !t.reimbursed) return;
            // (2026-07-13) Fix ReferenceError: activeValue is not defined; prev: activeValue
            const match = window.checkPeriod ? window.checkPeriod(t, monthContext.filterValue, 0, now) : (() => {
                const d = parseTxnDate(t.date || t.createdAt);
                return d && d.getFullYear() === year && d.getMonth() === month;
            })();
            if (!match) return;

            const originalAmt = Math.abs(Number(t.manualAmount !== undefined ? t.manualAmount : (t.amount || 0)));
            const paidAmt = t.reimbursementAmount !== undefined ? Number(t.reimbursementAmount) : originalAmt;
            const unpaidAmt = Math.max(0, originalAmt - paidAmt);

            if (unpaidAmt > 0.01) {
                unpaidTotal += unpaidAmt;
                unpaidReimbCount++;
            }
            if (paidAmt > 0.01) {
                paidTotal += Math.min(originalAmt, paidAmt);
                paidReimbCount++;
            }

            // Pending = unpaid portion of online reimbursements that are not 100% paid
            if (t.reimbursementType === 'online' && unpaidAmt > 0.01) {
                pendingTotal += unpaidAmt;
                pendingReimbCount++;
            }
        });

        const cashLabelEl = document.getElementById('summary-reimb-cash-label');
        const totalLabelEl = document.getElementById('summary-reimb-total-label');
        const onlineLabelEl = document.getElementById('summary-reimb-online-label');
        const unpaidLabelEl = document.getElementById('summary-reimb-unpaid-label');
        const pendingLabelEl = document.getElementById('summary-reimb-pending-label');
        const paidLabelEl = document.getElementById('summary-reimb-paid-label');

        if (cashLabelEl) cashLabelEl.textContent = `Cash Reimb. (${cashReimbCount})`;
        if (totalLabelEl) totalLabelEl.textContent = `Total Reimb. (${totalReimbCount})`;
        if (onlineLabelEl) onlineLabelEl.textContent = `Online Reimb. (${onlineReimbCount})`;
        if (unpaidLabelEl) unpaidLabelEl.textContent = `Unpaid Reimb. (${unpaidReimbCount})`;
        if (pendingLabelEl) pendingLabelEl.textContent = `Pending Reimb. (${pendingReimbCount})`;
        if (paidLabelEl) paidLabelEl.textContent = `Paid Reimb. (${paidReimbCount})`;

        if (summaryReimbUnpaidEl) {
            summaryReimbUnpaidEl.textContent = isHidden ? '₱******' : `${peso}${unpaidTotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            summaryReimbUnpaidEl.style.color = unpaidTotal > 0 ? '#ef4444' : '';
            triggerSoftFadeInElement(summaryReimbUnpaidEl);
        }
        if (summaryReimbPendingEl) {
            summaryReimbPendingEl.textContent = isHidden ? '₱******' : `${peso}${pendingTotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            triggerSoftFadeInElement(summaryReimbPendingEl);
        }
        if (summaryReimbPaidEl) {
            summaryReimbPaidEl.textContent = isHidden ? '₱******' : `${peso}${paidTotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            triggerSoftFadeInElement(summaryReimbPaidEl);
        }
        if (summaryCount) {
            summaryCount.textContent = String(thisMonthTxns.length);
            triggerSoftFadeInElement(summaryCount);
        }

        if (summaryChange) {
            // (2026-07-13) Added diff amount next to comparison pct; prev: only pct
            if (lastMonthTotal > 0) {
                const pct = ((thisMonthTotal - lastMonthTotal) / lastMonthTotal) * 100;
                const diff = Math.abs(thisMonthTotal - lastMonthTotal);
                const diffStr = isHidden ? '******' : ((thisMonthTotal >= lastMonthTotal ? '+' : '-') + peso + Math.round(diff).toLocaleString());
                summaryChange.textContent = `${pct > 0 ? arrowUp : arrowDown} ${Math.abs(pct).toFixed(0)}% (${diffStr})`;
                summaryChange.className = `s-value ${pct > 0 ? 'red' : 'green'}`;
            } else {
                summaryChange.textContent = emDash;
                summaryChange.className = 's-value';
            }
            triggerSoftFadeInElement(summaryChange);
        }

        if (summaryTopCat) {
            const catTotals = {};
            thisMonthTxns.forEach((t) => {
                const mapped = getMerchantDisplay(t.merchant, t);
                const cat = t.manualCategory || mapped.category || 'Uncategorized';
                const label = typeof displayCategoryName === 'function' ? displayCategoryName(cat) : cat;
                catTotals[label] = (catTotals[label] || 0) + getAmt(t);
            });
            const topCat = Object.entries(catTotals).sort((a, b) => b[1] - a[1])[0];
            summaryTopCat.textContent = topCat ? topCat[0] : emDash;
            triggerSoftFadeInElement(summaryTopCat);
        }

        window.thisMonthTxns = thisMonthTxns;
        if (typeof window.updateAISummary === 'function') {
            clearTimeout(window.aiSummaryTimeout);
            window.aiSummaryTimeout = setTimeout(() => {
                window.updateAISummary(thisMonthTxns);
            }, 2000);
        }

        if (window.syncWidgets) window.syncWidgets();
    } catch (error) {
        console.warn('updateInsightCards fallback triggered', error);
        setZeroState();
    }
}
window.__appUiUpdateInsightCards = updateInsightCards;
window.updateInsightCards = updateInsightCards;

export function initPrivacyLock() {
    const pin = localStorage.getItem('wallet_privacy_pin');
    const isUnlocked = sessionStorage.getItem('wallet_unlocked') === 'true';
    if (pin && !isUnlocked) {
        const lockEl = document.getElementById('privacy-lock');
        if (lockEl) lockEl.style.display = 'flex';
        if (window.PublicKeyCredential) {
            const bioBtn = document.getElementById('bio-btn');
            if (bioBtn) bioBtn.style.display = 'flex';
        }
    }
}

export async function tryBiometricUnlock() {
    const confirmed = await window.showAppDialog({
        title: 'Biometric Unlock',
        message: 'Authenticate using FaceID / Fingerprint?',
        confirm: true
    });
    if (confirmed) {
        const lockEl = document.getElementById('privacy-lock');
        if (lockEl) lockEl.style.display = 'none';
        sessionStorage.setItem('wallet_unlocked', 'true');
        if (window.showToast) window.showToast('Authenticated via Biometrics');
    }
}

export function drawCashFlowChart() {
    const container = document.getElementById('cashflow-bars');
    if (!container || !window.allTxns) return;

    const monthContext = getDashboardMonthContext();
    const referenceDate = monthContext.referenceDate;
    const months = [];
    for (let i = 5; i >= 0; i--) {
        const d = new Date(referenceDate);
        d.setDate(1);
        d.setMonth(d.getMonth() - i);
        months.push({
            name: d.toLocaleDateString('en-US', { month: 'short' }),
            month: d.getMonth(),
            year: d.getFullYear(),
            income: 0,
            expense: 0
        });
    }

    window.allTxns.forEach(t => {
        const d = new Date(t.date);
        const mIdx = months.findIndex(m => m.month === d.getMonth() && m.year === d.getFullYear());
        if (mIdx > -1) {
            const mapped = getMerchantDisplay(t.merchant, t);
            const amt = Math.abs(t.manualAmount !== undefined ? t.manualAmount : (t.amount || 0));
            if (!t.excluded && !t.refund && !t.reimbursed) {
                if (mapped.category === 'Income') months[mIdx].income += amt;
                else months[mIdx].expense += amt;
            }
        }
    });

    const maxVal = Math.max(...months.map(m => Math.max(m.income, m.expense)), 1000);
    
    let html = '';
    months.forEach(m => {
        const incH = (m.income / maxVal) * 80;
        const expH = (m.expense / maxVal) * 80;
        html += `
            <div class="bar-group">
                <div class="bars-pair">
                    <div class="bar bar-income" style="height: ${incH}px;" title="Income: ₱${m.income.toLocaleString()}"></div>
                    <div class="bar bar-expense" style="height: ${expH}px;" title="Expense: ₱${m.expense.toLocaleString()}"></div>
                </div>
                <div class="bar-label">${m.name}</div>
            </div>
        `;
    });
    container.innerHTML = repairTextArtifacts(html);
}

function checkDailySummary() {
    const uid = window.auth?.currentUser?.uid;
    if (!uid || window.auth?.currentUser?.isAnonymous) return;
    const engine = window.NotificationsEngine;
    if (!engine?.triggerNotification) return;

    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    yesterday.setHours(0, 0, 0, 0);
    const todayStart = new Date(yesterday);
    todayStart.setDate(todayStart.getDate() + 1);

    const allSources = [];
    const seen = new Set();
    const pushTxn = (txn, sourceKey = 'default') => {
        if (!txn || typeof txn !== 'object') return;
        const txnId = String(txn.id || '');
        const key = `${sourceKey}:${txnId}:${txn.date || ''}:${txn.merchant || txn.name || ''}:${txn.amount || txn.manualAmount || 0}`;
        if (seen.has(key)) return;
        seen.add(key);
        allSources.push(txn);
    };

    if (window.walletTxns && typeof window.walletTxns === 'object') {
        Object.entries(window.walletTxns).forEach(([account, txns]) => {
            (Array.isArray(txns) ? txns : []).forEach((txn) => pushTxn(txn, account));
        });
    }
    (Array.isArray(window.budgetManualTxns) ? window.budgetManualTxns : []).forEach((txn) => pushTxn(txn, 'budget_manual'));
    (Array.isArray(window.allTxns) ? window.allTxns : []).forEach((txn) => pushTxn(txn, window.currentAccount || 'current'));

    let spentYesterday = 0;
    allSources.forEach((txn) => {
        if (txn.excluded || txn.refund || txn.reimbursed) return;
        const txnDate = new Date(txn.date);
        if (Number.isNaN(txnDate.getTime())) return;
        if (txnDate < yesterday || txnDate >= todayStart) return;
        const mapped = window.getMerchantDisplay ? window.getMerchantDisplay(txn.merchant || txn.name, txn) : null;
        if (mapped?.category === 'Income') return;
        const amount = Math.abs(Number(txn.manualAmount !== undefined ? txn.manualAmount : txn.amount) || 0);
        spentYesterday += amount;
    });

    if (spentYesterday <= 4000) return;

    const dayKey = formatLocalDate(yesterday);
    const meta = {
        action: 'open_budget_overview',
        dayKey,
        spentAmount: Math.round(spentYesterday * 100) / 100,
        threshold: 4000,
        notificationKey: `daily_summary_${dayKey}`
    };
    const title = 'Daily Summary';
    const body = `Yesterday you spent \u20B1${Math.round(spentYesterday).toLocaleString()}. Check your trends to see how you're doing!`;

    engine.triggerNotification(uid, title, body, 'daily_summary', meta)
        .catch((error) => console.warn('Daily summary notification failed:', error));
}

export function detectSubscriptions() {
    const container = document.getElementById('subscription-grid');
    const section = document.getElementById('subscription-insights');
    if (!container || !section || !window.allTxns) return;

    const now = new Date();
    const targetMonth = now.getMonth();
    const targetYear = now.getFullYear();

    const merchantMap = {};

    window.allTxns.forEach(t => {
        if (t.excluded || t.refund || t.reimbursed) return;
        const mapped = window.getMerchantDisplay ? window.getMerchantDisplay(t.merchant, t) : null;
        if (!mapped || mapped.category === 'Income') return;
        
        const name = mapped.name || t.merchant;
        if (!merchantMap[name]) merchantMap[name] = { name, icon: mapped.icon, cat: mapped.category, monthlySpend: {} };
        const d = new Date(t.date);
        const key = `${d.getMonth()}-${d.getFullYear()}`;
        const amt = t.manualAmount !== undefined ? t.manualAmount : (t.amount || 0);
        merchantMap[name].monthlySpend[key] = (merchantMap[name].monthlySpend[key] || 0) + amt;
    });

    const subs = [];
    Object.values(merchantMap).forEach(m => {
        const monthKeys = Object.keys(m.monthlySpend);
        if (monthKeys.length < 2) return;

        const sortedKeys = monthKeys.sort((a,b) => {
            const [ma, ya] = a.split('-').map(Number);
            const [mb, yb] = b.split('-').map(Number);
            return ya === yb ? ma - mb : ya - yb;
        });

        let maxConsecutive = 0;
        let currentConsecutive = 0;
        let lastMonthIndex = -1;

        sortedKeys.forEach(k => {
            const [mon, yr] = k.split('-').map(Number);
            const monthIndex = yr * 12 + mon;
            if (lastMonthIndex === -1 || monthIndex === lastMonthIndex + 1) {
                currentConsecutive++;
            } else {
                currentConsecutive = 1;
            }
            lastMonthIndex = monthIndex;
            if (currentConsecutive > maxConsecutive) maxConsecutive = currentConsecutive;
        });

        const mName = m.name.toLowerCase();
        const isWhitelisted = mName.includes('spotify') || mName.includes('traders connect') ||
                              mName.includes('mr diy') || mName.includes('mrdiy') ||
                              mName.includes('tecfuel') || mName.includes('tec fuel') ||
                              mName.includes('jollibee') || mName.includes('shell') ||
                              mName.includes('petron') || mName.includes('globe') || mName.includes('gomo');
        
        const last4Months = [];
        for (let i = 0; i < 4; i++) {
            const d = new Date(targetYear, targetMonth - i, 1);
            last4Months.push(`${d.getMonth()}-${d.getFullYear()}`);
        }
        const presentInLast4 = last4Months.filter(k => m.monthlySpend[k]).length;
        
        if (isWhitelisted) {
            if (presentInLast4 < 2) return;
        } else if (maxConsecutive < 4) return;

        const currentKey = `${targetMonth}-${targetYear}`;
        m.currentMonthSpend = m.monthlySpend[currentKey] || 0;

        let historicalSum = 0;
        let historicalCount = 0;
        monthKeys.forEach(k => {
            if (k !== currentKey) {
                historicalSum += m.monthlySpend[k];
                historicalCount++;
            }
        });
        m.averageSpend = historicalCount > 0 ? (historicalSum / historicalCount) : m.currentMonthSpend;
        subs.push(m);
    });

    if (subs.length === 0) {
        section.style.display = 'none';
        return;
    }

    section.style.display = 'block';
    container.innerHTML = repairTextArtifacts(subs.sort((a,b) => b.currentMonthSpend - a.currentMonthSpend).map(g => {
        const perc = g.averageSpend > 0 ? (g.currentMonthSpend / g.averageSpend) * 100 : 0;
        const statusColor = g.currentMonthSpend > g.averageSpend ? '#ef4444' : '#10b981';
        return `
            <div class="sub-item">
                <div class="sub-icon-box">
                    <i class="material-icons">${g.icon || 'star'}</i>
                </div>
                <div class="sub-info">
                    <div class="sub-name">${g.name}</div>
                    <div class="sub-label">AVG ₱${Math.round(g.averageSpend).toLocaleString()}</div>
                </div>
                <div class="sub-val" style="color: ${statusColor}">
                    ₱${Math.round(g.currentMonthSpend).toLocaleString()}
                </div>
            </div>
        `;
    }).join(''));
}

// Profile Dropdown Management
export function toggleProfileDropdown(e) {
    if (e) e.stopPropagation();
    const dropdown = document.getElementById('profile-dropdown');
    if (dropdown) {
        const isActive = dropdown.classList.toggle('active');
        if (isActive) {
            triggerHaptic('light');
            if (window.NavState) {
                window.NavState.pushModalState('profile-dropdown', () => {
                    dropdown.classList.remove('active');
                });
            }
        } else {
            if (window.NavState) window.NavState.popModalState('profile-dropdown');
        }
    }
}

// Notification Center Management
function getNotifClearWatermarkKey(uid) {
    return `smartwallet_notifications_cleared_at_${uid || 'guest'}`;
}

function readNotifClearWatermark(uid) {
    const value = Number(localStorage.getItem(getNotifClearWatermarkKey(uid)) || '0');
    return Number.isFinite(value) && value > 0 ? value : 0;
}

function passesNotificationInstallEpoch(uid, createdAtMs) {
    const engine = window.NotificationsEngine;
    if (!engine?.isNotificationVisibleForCurrentInstall) return true;
    const ms = Number(createdAtMs || 0);
    if (!Number.isFinite(ms) || ms <= 0) return true;
    return engine.isNotificationVisibleForCurrentInstall(uid, ms);
}

function writeNotifClearWatermark(uid, ts = Date.now()) {
    try {
        localStorage.setItem(getNotifClearWatermarkKey(uid), String(ts));
    } catch (e) {}
}

function isNotifOlderThanClear(item, watermarkMs) {
    const createdAtMs = Number(item?.createdAtMs || new Date(item?.time || 0).getTime() || 0);
    return watermarkMs > 0 && createdAtMs > 0 && createdAtMs <= watermarkMs;
}

function getNotifRenderCacheKey(uid) {
    return `smartwallet_notification_render_cache_${uid || 'guest'}`;
}

function readNotifRenderCache(uid) {
    try {
        const raw = JSON.parse(localStorage.getItem(getNotifRenderCacheKey(uid)) || '[]');
        return Array.isArray(raw) ? raw : [];
    } catch (e) {
        return [];
    }
}

function writeNotifRenderCache(uid, items) {
    try {
        const safe = Array.isArray(items) ? items.slice(0, 40) : [];
        localStorage.setItem(getNotifRenderCacheKey(uid), JSON.stringify(safe));
    } catch (e) {}
}

function renderNotificationItemsIntoList(list, items) {
    window.__notificationActionMap = {};
    list.innerHTML = getLimitedNotificationItems(items)
        .map(data => {
            const id = data.id;
            const safeTitle = repairTextArtifacts(String(data.title || 'Notification'));
            const safeBody = repairNotificationTextArtifacts(String(data.body || ''), safeTitle);
            window.__notificationActionMap[id] = {
                action: data.action || null,
                meta: data.meta || null,
                isLocalFallback: Boolean(data.isLocalFallback)
            };
            return `
                <div class="notif-item ${!data.isRead ? 'unread' : ''}" onclick="window.handleNotificationClick('${id}')">
                    <div class="notif-icon ${getNotifTone(data)}">
                        <i class="material-icons">${getNotifIcon(data)}</i>
                    </div>
                    <div class="notif-content">
                        <div class="notif-title">${safeTitle}</div>
                        <div class="notif-body">${safeBody}</div>
                        <div class="notif-date">${formatNotifTimestamp(data.createdAtMs)}</div>
                    </div>
                    <div class="notif-actions" onclick="window.toggleNotifDropdown(event, '${id}')">
                        <i class="material-icons">more_vert</i>
                    </div>
                    <div class="notif-dropdown" id="notif-dropdown-${id}" onclick="event.stopPropagation()">
                        <div class="notif-dropdown-item" onclick="window.markNotifUnread('${id}')">
                            <i class="material-icons">mark_as_unread</i> Mark as Unread
                        </div>
                        <div class="notif-dropdown-item delete" onclick="window.deleteNotif('${id}')">
                            <i class="material-icons">delete_outline</i> Delete Alert
                        </div>
                    </div>
                </div>
            `;
        }).join('');
}

export function toggleNotificationCenter(e) {
    if (e) e.stopPropagation();
    const sidebar = document.getElementById('notification-center');
    console.log('🔔 toggleNotificationCenter called. Sidebar found:', !!sidebar);
    
    if (!sidebar) {
        console.error('⚠️ Notification sidebar element (#notification-center) NOT FOUND in DOM');
        return;
    }
    
    const isActive = sidebar.classList.toggle('active');
    
    if (isActive) {
        renderNotifications();
        // Opening the center should consume unread state immediately.
        setTimeout(() => {
            if (typeof window.markAllNotificationsRead === 'function') {
                window.markAllNotificationsRead();
            }
        }, 120);
        triggerHaptic('light');
        
        // Push modal state for universal back button
        if (window.NavState) {
            window.NavState.pushModalState('notification-center', () => {
                sidebar.classList.remove('active');
            });
        }
    } else {
        if (window.NavState) {
            window.NavState.popModalState('notification-center');
        }
    }
}

function seedBudgetThresholdNotificationsFromSnapshot() {
    const snapshot = window.lastBudgetNotificationSnapshot;
    const engine = window.NotificationsEngine;
    const uid = snapshot?.uid || window.auth?.currentUser?.uid || localStorage.getItem('wallet_last_uid');
    if (!isCurrentBudgetNotificationSnapshot(snapshot) || !uid || !engine?.ensureBudgetThresholdInApp) return;

    ensureBudgetThresholdLocalFallback('Needs', snapshot.needsTotal, snapshot.needsLimit);
    ensureBudgetThresholdLocalFallback('Wants', snapshot.wantsTotal, snapshot.wantsLimit);
    ensureBudgetThresholdLocalFallback('Savings', snapshot.savingsThresholdTotal, snapshot.savingsLimit);
    ensureBudgetThresholdNotificationFromSnapshot(uid, snapshot);

    if (snapshot.needsReadyToDisplay && Number.isFinite(snapshot.needsLimit) && snapshot.needsLimit > 0) {
        engine.ensureBudgetThresholdInApp(uid, 'Needs', snapshot.needsTotal, snapshot.needsLimit);
    }
    if (snapshot.wantsReadyToDisplay && Number.isFinite(snapshot.wantsLimit) && snapshot.wantsLimit > 0) {
        engine.ensureBudgetThresholdInApp(uid, 'Wants', snapshot.wantsTotal, snapshot.wantsLimit);
    }
    if (snapshot.savingsReadyToDisplay && Number.isFinite(snapshot.savingsLimit) && snapshot.savingsLimit > 0) {
        engine.ensureBudgetThresholdInApp(uid, 'Savings', snapshot.savingsThresholdTotal, snapshot.savingsLimit);
    }
}

export async function forceBudgetNotificationCheck() {
    if (typeof window.updateTripleProgressBar === 'function') {
        window.updateTripleProgressBar();
    }

    const snapshot = window.lastBudgetNotificationSnapshot;
    const uid = snapshot?.uid || window.auth?.currentUser?.uid || localStorage.getItem('wallet_last_uid');
    // (2026-07-13) Suppress notifications while loading or over 100%; prev: fired
    if (!isCurrentBudgetNotificationSnapshot(snapshot) || !uid || !window.NotificationsEngine || window.isInitialLoading || !window.hasBudgetLiveData) return;

    seedBudgetThresholdNotificationsFromSnapshot();

    const jobs = [];
    ensureBudgetThresholdNotificationFromSnapshot(uid, snapshot);
    if (snapshot.needsReadyToDisplay && Number.isFinite(snapshot.needsLimit) && snapshot.needsLimit > 0) {
        if (window.NotificationsEngine.ensureBudgetThresholdInApp) {
            window.NotificationsEngine.ensureBudgetThresholdInApp(uid, 'Needs', snapshot.needsTotal, snapshot.needsLimit);
        }
        jobs.push(window.NotificationsEngine.checkBudgetThresholds(uid, 'Needs', snapshot.needsTotal, snapshot.needsLimit));
        jobs.push(window.NotificationsEngine.checkVelocity(uid, 'Needs', snapshot.todayNeeds, snapshot.fullNeedsLimit));
    }
    if (snapshot.wantsReadyToDisplay && Number.isFinite(snapshot.wantsLimit) && snapshot.wantsLimit > 0) {
        if (window.NotificationsEngine.ensureBudgetThresholdInApp) {
            window.NotificationsEngine.ensureBudgetThresholdInApp(uid, 'Wants', snapshot.wantsTotal, snapshot.wantsLimit);
        }
        jobs.push(window.NotificationsEngine.checkBudgetThresholds(uid, 'Wants', snapshot.wantsTotal, snapshot.wantsLimit));
        jobs.push(window.NotificationsEngine.checkVelocity(uid, 'Wants', snapshot.todayWants, snapshot.fullWantsLimit));
    }
    if (snapshot.savingsReadyToDisplay && Number.isFinite(snapshot.savingsLimit) && snapshot.savingsLimit > 0) {
        if (window.NotificationsEngine.ensureBudgetThresholdInApp) {
            window.NotificationsEngine.ensureBudgetThresholdInApp(uid, 'Savings', snapshot.savingsThresholdTotal, snapshot.savingsLimit);
        }
        jobs.push(window.NotificationsEngine.checkBudgetThresholds(uid, 'Savings', snapshot.savingsThresholdTotal, snapshot.savingsLimit));
    }

    if (!jobs.length) return;
    await Promise.allSettled(jobs);
}

function getLocalFallbackNotifications() {
    try {
        const raw = getStoredLocalFallbackNotificationsRaw();
        if (!Array.isArray(raw)) return [];
        return raw.map(item => ({
            id: `local-${item.id}`,
            title: repairTextArtifacts(item.title || 'Notification'),
            body: repairNotificationTextArtifacts(item.message || '', item.title || 'Notification'),
            type: item.type || 'general',
            isRead: item.unread === false,
            createdAtMs: Number(new Date(item.time).getTime()) || Date.now(),
            isLocalFallback: true,
            action: item.action || null,
            meta: item.meta || null
        }));
    } catch (e) {
        return [];
    }
}

function getStoredLocalFallbackNotificationsRaw() {
    try {
        const raw = JSON.parse(localStorage.getItem('smartwallet_notifications') || '[]');
        return Array.isArray(raw) ? raw : [];
    } catch (e) {
        return [];
    }
}

function writeLocalFallbackNotifications(items) {
    try {
        localStorage.setItem('smartwallet_notifications', JSON.stringify(items));
    } catch (e) {
        console.warn('Failed to persist local fallback notifications:', e);
    }
}

function ensureBudgetThresholdLocalFallback(category, current, limitAmount) {
    if (!Number.isFinite(current) || !Number.isFinite(limitAmount) || limitAmount <= 0) return false;

    // (2026-07-13) Block notifications for non-current months; prev: fired for any filter including old months
    const _rn = new Date();
    const _realMonthKey = `${_rn.getFullYear()}-${String(_rn.getMonth()+1).padStart(2,'0')}`;
    const _snap = window.lastBudgetNotificationSnapshot || {};
    const _activeMonthKey = _snap.monthKey || _realMonthKey;
    const _filterVal = _snap.filterVal || 'this_month';
    const _isCurrentMonth = _activeMonthKey === _realMonthKey && (_filterVal === 'this_month' || _filterVal === _realMonthKey || ['today','this_week','last_week','last_7_days','first_15','last_15'].includes(_filterVal));
    if (!_isCurrentMonth) return false;


    const pct = (current / limitAmount) * 100;
    const monthKey = getBudgetProgressMonthKey();
    const categoryKey = window.NotificationsEngine?.normalizeCategoryKey
        ? window.NotificationsEngine.normalizeCategoryKey(category)
        : String(category || 'general').trim().toLowerCase();

    const uid = window.auth?.currentUser?.isAnonymous
        ? null
        : (window.auth?.currentUser?.uid || localStorage.getItem('wallet_last_uid') || 'guest');

    const existingState = window.NotificationsEngine?.getBudgetThresholdState
        ? window.NotificationsEngine.getBudgetThresholdState(uid, categoryKey, monthKey)
        : 0;

    if (existingState >= 100) return false;

    let tier = null;
    if (pct >= 100) {
        tier = {
            pct: 100,
            title: 'Limit Reached',
            body: `Red Alert: You've hit 100% of your ${category} budget!`
        };
    } else if (pct >= 90) {
        tier = {
            pct: 90,
            title: 'Orange Alert',
            body: `Critical Level: Only P${Math.floor(limitAmount - current).toLocaleString()} left for ${category}.`
        };
    } else if (pct >= 70) {
        tier = {
            pct: 70,
            title: 'Heads up',
            body: `Heads up: You've used 70% of your ${category} budget.`
        };
    }

    if (!tier || tier.pct <= existingState) return false;

    const type = `threshold_${categoryKey}_${tier.pct}_${monthKey}`;
    const meta = {
        action: 'open_budget_overview',
        category: categoryKey,
        thresholdPct: tier.pct,
        monthKey
    };

    const existing = getStoredLocalFallbackNotificationsRaw().some(item =>
        item?.type === type
        || (
            item?.meta?.category === meta.category
            && String(item?.meta?.monthKey || '') === String(meta.monthKey)
            && Number(item?.meta?.thresholdPct || 0) === Number(meta.thresholdPct)
        )
    );

    if (existing) {
        if (window.NotificationsEngine?.setBudgetThresholdState) {
            window.NotificationsEngine.setBudgetThresholdState(uid, categoryKey, monthKey, Math.max(existingState, tier.pct));
        }
        return false;
    }

    if (uid && window.NotificationsEngine?.triggerNotification) {
        window.NotificationsEngine.triggerNotification(uid, tier.title, tier.body, type, meta)
            .catch(err => console.warn('Budget threshold Firestore save failed:', err));
        return true;
    }

    createNotification(tier.title, tier.body, type, null, meta);
    return true;
}

function getThresholdNotifMeta(item) {
    const meta = item?.meta || null;
    const type = String(item?.type || '');
    if (meta?.category && meta?.monthKey && Number(meta?.thresholdPct || 0) > 0) {
        return {
            category: String(meta.category),
            monthKey: String(meta.monthKey),
            thresholdPct: Number(meta.thresholdPct || 0),
            cycle: Number(meta.cycle || 0)
        };
    }
    const match = type.match(/^threshold_([^_]+)_(70|90|100)_(\d{4}-\d{2})(?:_cycle_(\d+))?$/);
    if (!match) return null;
    return {
        category: match[1],
        thresholdPct: Number(match[2]),
        monthKey: match[3],
        cycle: Number(match[4] || 0)
    };
}

function collapseThresholdNotificationItems(items) {
    const passthrough = [];
    const grouped = new Map();

    for (const item of items || []) {
        const meta = getThresholdNotifMeta(item);
        if (!meta) {
            passthrough.push(item);
            continue;
        }
        const groupKey = `${meta.category}|${meta.monthKey}|${Number(meta.cycle || 0)}`;
        const currentScore = Number(meta.thresholdPct || 0);
        const currentTime = Number(item?.createdAtMs || new Date(item?.time || 0).getTime() || 0);
        const existing = grouped.get(groupKey);
        if (!existing) {
            grouped.set(groupKey, { item, meta, score: currentScore, time: currentTime });
            continue;
        }
        const currentIsRemote = !item?.isLocalFallback;
        const existingIsRemote = !existing.item?.isLocalFallback;
        if (
            currentScore > existing.score
            || (
                currentScore === existing.score
                && currentIsRemote
                && !existingIsRemote
            )
            || (
                currentScore === existing.score
                && currentIsRemote === existingIsRemote
                && currentTime > 0
                && (existing.time <= 0 || currentTime < existing.time)
            )
        ) {
            grouped.set(groupKey, { item, meta, score: currentScore, time: currentTime });
        }
    }

    return [...passthrough, ...[...grouped.values()].map(entry => entry.item)];
}

function getGoalNotifMeta(item) {
    const meta = item?.meta || {};
    if (meta.goalId && meta.milestone) {
        return {
            goalId: String(meta.goalId),
            milestone: String(meta.milestone),
            cycle: Number(meta.cycle || 0)
        };
    }

    const type = String(item?.type || '');
    const m = type.match(/^goal_(.+)_(50|75|100|1000)(?:_cycle_(\d+))?$/i);
    if (!m) return null;
    return {
        goalId: m[1],
        milestone: m[2],
        cycle: Number(m[3] || meta.cycle || 0)
    };
}

function collapseGoalNotificationItems(items) {
    const passthrough = [];
    const grouped = new Map();

    for (const item of items || []) {
        const g = getGoalNotifMeta(item);
        if (!g) {
            passthrough.push(item);
            continue;
        }
        const groupKey = `${g.goalId}|${g.milestone}|${g.cycle}`;
        const currentTime = Number(item?.createdAtMs || new Date(item?.time || 0).getTime() || 0);
        const existing = grouped.get(groupKey);
        if (!existing) {
            grouped.set(groupKey, { item, time: currentTime });
            continue;
        }
        const currentIsRemote = !item?.isLocalFallback;
        const existingIsRemote = !existing.item?.isLocalFallback;
        if (
            currentTime > existing.time
            || (
                currentTime === existing.time
                && currentIsRemote
                && !existingIsRemote
            )
        ) {
            grouped.set(groupKey, { item, time: currentTime });
        }
    }

    return [...passthrough, ...[...grouped.values()].map(entry => entry.item)];
}

function getMonthlySummaryNotifKey(item) {
    const rawTitle = repairTextArtifacts(String(item?.title || ''));
    const monthKey = String(item?.meta?.monthKey || '');
    if (monthKey && String(item?.type || '') === 'monthly_comparison') {
        return `monthly:${monthKey}`;
    }
    if (/summary$/i.test(rawTitle)) {
        return `summary:${rawTitle.toLowerCase()}`;
    }
    return null;
}

function getDailySummaryNotifKey(item) {
    const rawTitle = repairTextArtifacts(String(item?.title || ''));
    const rawBody = repairTextArtifacts(String(item?.body || item?.message || ''));
    if (!/^daily summary$/i.test(rawTitle) && !/^yesterday you spent/i.test(rawBody)) {
        return null;
    }
    const createdAtMs = Number(item?.createdAtMs || new Date(item?.time || 0).getTime() || 0);
    if (!createdAtMs) return `daily:${rawTitle.toLowerCase()}`;
    return `daily:${new Date(createdAtMs).toISOString().slice(0, 10)}`;
}

function getTuitionReminderNotifKey(item) {
    try {
        const rawTitle = repairTextArtifacts(String(item?.title || ''));
        const rawBody = repairTextArtifacts(String(item?.body || item?.message || ''));
        if (
            !/^tuition reminder$/i.test(rawTitle)
            && !(/friendly reminder/i.test(rawBody) && /tuition/i.test(rawBody))
            && !/tuition'?s due today\/tomorrow/i.test(rawBody)
        ) {
            return null;
        }
        const explicitMonthKey = String(item?.meta?.monthKey || item?.meta?.dueMonthKey || '');
        if (explicitMonthKey) return `tuition:${explicitMonthKey}`;
        const createdAtMs = Number(item?.createdAtMs || new Date(item?.time || 0).getTime() || 0);
        if (!createdAtMs) return 'tuition:general';
        const createdDate = new Date(createdAtMs);
        if (Number.isNaN(createdDate.getTime())) return 'tuition:general';
        return `tuition:${createdDate.toISOString().slice(0, 7)}`;
    } catch (error) {
        console.warn('Tuition reminder key generation failed:', error);
        return null;
    }
}

function collapseMonthlySummaryNotificationItems(items) {
    const passthrough = [];
    const grouped = new Map();

    for (const item of items || []) {
        const groupKey = getMonthlySummaryNotifKey(item);
        if (!groupKey) {
            passthrough.push(item);
            continue;
        }
        const currentTime = Number(item?.createdAtMs || new Date(item?.time || 0).getTime() || 0);
        const existing = grouped.get(groupKey);
        if (!existing || currentTime > existing.time) {
            grouped.set(groupKey, { item, time: currentTime });
        }
    }

    return [...passthrough, ...[...grouped.values()].map(entry => entry.item)];
}

function collapseTuitionReminderNotificationItems(items) {
    const passthrough = [];
    const grouped = new Map();

    for (const item of items || []) {
        const groupKey = getTuitionReminderNotifKey(item);
        if (!groupKey) {
            passthrough.push(item);
            continue;
        }
        const currentTime = Number(item?.createdAtMs || new Date(item?.time || 0).getTime() || 0);
        const existing = grouped.get(groupKey);
        if (!existing || currentTime > existing.time) {
            grouped.set(groupKey, { item, time: currentTime });
        }
    }

    return [...passthrough, ...[...grouped.values()].map(entry => entry.item)];
}

function collapseDailySummaryNotificationItems(items) {
    const passthrough = [];
    const grouped = new Map();

    for (const item of items || []) {
        const groupKey = getDailySummaryNotifKey(item);
        if (!groupKey) {
            passthrough.push(item);
            continue;
        }
        const currentTime = Number(item?.createdAtMs || new Date(item?.time || 0).getTime() || 0);
        const existing = grouped.get(groupKey);
        if (!existing || currentTime > existing.time) {
            grouped.set(groupKey, { item, time: currentTime });
        }
    }

    return [...passthrough, ...[...grouped.values()].map(entry => entry.item)];
}

function selectBudgetThresholdCandidate(uid, pctMap) {
    const trigger = readBudgetTrigger(uid);
    if (!trigger) return null;

    const allowedCategories = Array.isArray(trigger.categories) && trigger.categories.length
        ? trigger.categories
        : Object.keys(pctMap || {});

    const candidates = allowedCategories
        .map(categoryKey => {
            const info = pctMap?.[categoryKey];
            if (!info) return null;
            const pct = roundBudgetPct(info.pct);
            const threshold = [100, 90, 70].find(level => pct >= level);
            if (!threshold) return null;
            return { ...info, categoryKey, pct, threshold };
        })
        .filter(Boolean)
        .sort((a, b) => {
            if (b.threshold !== a.threshold) return b.threshold - a.threshold;
            if (b.pct !== a.pct) return b.pct - a.pct;
            return 0;
        });

    return candidates[0] || null;
}

function ensureSavedBudgetPctNotifications() {
    const monthKey = localStorage.getItem(BUDGET_PROGRESS_MONTH_KEY) || getBudgetProgressMonthKey();
    const uid = localStorage.getItem(BUDGET_PROGRESS_UID_KEY) || localStorage.getItem('wallet_last_uid') || 'guest';
    const filterVal = localStorage.getItem(BUDGET_PROGRESS_FILTER_KEY) || 'this_month';
    if (filterVal !== 'this_month') return false;
    const trigger = readBudgetTrigger(uid);
    if (!trigger) return false;

    const items = getStoredLocalFallbackNotificationsRaw();
    const pctMap = {
        needs: {
            label: 'Needs',
            pct: roundBudgetPct(localStorage.getItem(BUDGET_PROGRESS_STORAGE_KEYS.needs))
        },
        wants: {
            label: 'Wants',
            pct: roundBudgetPct(localStorage.getItem(BUDGET_PROGRESS_STORAGE_KEYS.wants))
        },
        savings: {
            label: 'Savings',
            pct: roundBudgetPct(localStorage.getItem(BUDGET_PROGRESS_STORAGE_KEYS.savings))
        }
    };
    const candidate = selectBudgetThresholdCandidate(uid, pctMap);
    if (!candidate) return false;

    const notifType = `threshold_${candidate.categoryKey}_${candidate.threshold}_${monthKey}`;
    const meta = {
        action: 'open_budget_overview',
        category: candidate.categoryKey,
        thresholdPct: candidate.threshold,
        monthKey,
        notificationKey: notifType
    };
    if (window.NotificationsEngine?.hasStoredInAppNotification?.(notifType, meta)) {
        consumeBudgetThresholdNotificationTrigger(uid, candidate.categoryKey);
        return false;
    }

    let title = 'Heads up';
    let body = `Heads up: You've used 70% of your ${candidate.label} budget.`;
    if (candidate.threshold >= 100) {
        title = 'Limit Reached';
        body = `Red Alert: You've hit 100% of your ${candidate.label} budget!`;
    } else if (candidate.threshold >= 90) {
        title = 'Orange Alert';
        body = `Critical Level: Your ${candidate.label} budget is already at ${Math.floor(candidate.pct)}%.`;
    }

    console.log('[BudgetProgress] seeded from saved pct', { uid, categoryKey: candidate.categoryKey, threshold: candidate.threshold, pct: candidate.pct });
    if (uid && window.NotificationsEngine?.triggerNotification) {
        window.NotificationsEngine.triggerNotification(uid, title, body, notifType, meta)
            .then(() => consumeBudgetThresholdNotificationTrigger(uid, candidate.categoryKey))
            .catch(err => console.warn('Saved pct notification sync failed:', err));
        return true;
    }

    createNotification(title, body, notifType, null, meta);
    consumeBudgetThresholdNotificationTrigger(uid, candidate.categoryKey);
    return true;
}

// (2026-07-13) Skip threshold if 100% already reached; prev: allowed repeat
function ensureBudgetThresholdNotificationFromPct(uid, categoryKey, label, pct, current, limitAmount) {
    const numericPct = roundBudgetPct(pct);
    if (!Number.isFinite(numericPct)) return false;
    const monthKey = getBudgetProgressMonthKey();
    const existingState = window.NotificationsEngine?.getBudgetThresholdState
        ? window.NotificationsEngine.getBudgetThresholdState(uid, categoryKey, monthKey)
        : 0;
    if (existingState >= 100) return false;

    const trigger = readBudgetTrigger(uid);
    if (!trigger) return false;
    const candidate = selectBudgetThresholdCandidate(uid, {
        [categoryKey]: { label, pct: numericPct, current, limit: limitAmount }
    });
    if (!candidate || candidate.categoryKey !== categoryKey) {
        return false;
    }

    const threshold = candidate.threshold;
    if (!threshold || threshold <= existingState) return false;

    const notifType = `threshold_${categoryKey}_${threshold}_${monthKey}`;
    const meta = {
        action: 'open_budget_overview',
        category: categoryKey,
        thresholdPct: threshold,
        monthKey,
        notificationKey: notifType
    };

    if (window.NotificationsEngine?.hasStoredInAppNotification?.(notifType, meta)) {
        consumeBudgetThresholdNotificationTrigger(uid, categoryKey);
        return false;
    }

    let title = 'Heads up';
    let body = `Heads up: You've used 70% of your ${label} budget.`;
    if (threshold >= 100) {
        title = 'Limit Reached';
        body = `Red Alert: You've hit 100% of your ${label} budget!`;
    } else if (threshold >= 90) {
        title = 'Orange Alert';
        body = `Critical Level: Only P${Math.floor(limitAmount - current).toLocaleString()} left for ${label}.`;
    }

    console.log('[BudgetProgress] force ensure notif', { uid, categoryKey, threshold, pct: numericPct });

    if (uid && window.NotificationsEngine?.triggerNotification) {
        window.NotificationsEngine.triggerNotification(uid, title, body, notifType, meta)
            .then(() => consumeBudgetThresholdNotificationTrigger(uid, categoryKey))
            .catch(err => console.warn('Forced threshold notification failed:', err));
        return true;
    }

    if (window.NotificationsEngine?.ensureStoredInAppNotification) {
        const created = window.NotificationsEngine.ensureStoredInAppNotification(title, body, notifType, meta);
        if (created) consumeBudgetThresholdNotificationTrigger(uid, categoryKey);
        return created;
    }

    createNotification(title, body, notifType, null, meta);
    consumeBudgetThresholdNotificationTrigger(uid, categoryKey);
    return true;
}

function ensureBudgetThresholdNotificationFromSnapshot(uid, snapshot) {
    if (!uid || !snapshot) return false;
    const pctMap = {
        needs: {
            label: 'Needs',
            pct: snapshot.needsPct,
            current: snapshot.needsTotal,
            limit: snapshot.needsLimit
        },
        wants: {
            label: 'Wants',
            pct: snapshot.wantsPct,
            current: snapshot.wantsTotal,
            limit: snapshot.wantsLimit
        },
        savings: {
            label: 'Savings',
            pct: snapshot.savingsPct,
            current: snapshot.savingsThresholdTotal,
            limit: snapshot.savingsLimit
        }
    };
    const candidate = selectBudgetThresholdCandidate(uid, pctMap);
    if (!candidate) return false;
    return ensureBudgetThresholdNotificationFromPct(
        uid,
        candidate.categoryKey,
        candidate.label,
        candidate.pct,
        candidate.current,
        candidate.limit
    );
}

const BUDGET_PROGRESS_STORAGE_KEYS = {
    needs: 'needs-pct',
    wants: 'wants-pct',
    savings: 'savings-pct'
};
const BUDGET_PROGRESS_MONTH_KEY = 'budget-pct-month-key';
const BUDGET_PROGRESS_UID_KEY = 'budget-pct-owner';
const BUDGET_PROGRESS_FILTER_KEY = 'budget-pct-filter';
const BUDGET_PROGRESS_DOC_ID = 'budget_progress_tracker';
const BUDGET_TRIGGER_PREFIX = 'smartwallet_budget_threshold_trigger_';
const BUDGET_THRESHOLD_CYCLE_PREFIX = 'smartwallet_budget_threshold_cycle_';

function roundBudgetPct(value) {
    const num = Number(value || 0);
    if (!Number.isFinite(num)) return 0;
    return Math.round(num * 100) / 100;
}

function getBudgetProgressMonthKey() {
    if (window.NotificationsEngine?.getCurrentMonthKey) {
        return window.NotificationsEngine.getCurrentMonthKey();
    }
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function getBudgetTriggerKey(uid) {
    return `${BUDGET_TRIGGER_PREFIX}${uid || 'guest'}`;
}

function getBudgetThresholdCycleKey(uid, categoryKey, monthKey, thresholdPct) {
    return `${BUDGET_THRESHOLD_CYCLE_PREFIX}${uid || 'guest'}_${categoryKey}_${monthKey}_${thresholdPct}`;
}

function readBudgetThresholdCycle(uid, categoryKey, monthKey, thresholdPct) {
    const stored = Number(localStorage.getItem(getBudgetThresholdCycleKey(uid, categoryKey, monthKey, thresholdPct)) || '0');
    return Number.isFinite(stored) && stored > 0 ? stored : 0;
}

function nextBudgetThresholdCycle(uid, categoryKey, monthKey, thresholdPct) {
    const next = readBudgetThresholdCycle(uid, categoryKey, monthKey, thresholdPct) + 1;
    try {
        localStorage.setItem(getBudgetThresholdCycleKey(uid, categoryKey, monthKey, thresholdPct), String(next));
    } catch (e) {
        console.warn('Failed to persist budget threshold cycle:', e);
    }
    return next;
}

function readBudgetTrigger(uid) {
    try {
        const raw = JSON.parse(localStorage.getItem(getBudgetTriggerKey(uid)) || 'null');
        if (!raw || typeof raw !== 'object') return null;
        const currentMonthKey = getBudgetProgressMonthKey();
        if (raw.monthKey !== currentMonthKey) return null;
        if (!raw.pending) return null;
        if (Date.now() - Number(raw.at || 0) > 10 * 60 * 1000) return null;
        return raw;
    } catch (e) {
        return null;
    }
}

function writeBudgetTrigger(uid, payload) {
    try {
        localStorage.setItem(getBudgetTriggerKey(uid), JSON.stringify(payload));
    } catch (e) {
        console.warn('Failed to persist budget trigger:', e);
    }
}

function clearBudgetTrigger(uid) {
    try {
        localStorage.removeItem(getBudgetTriggerKey(uid));
    } catch (e) {
        console.warn('Failed to clear budget trigger:', e);
    }
}

function queueBudgetThresholdNotificationTrigger(uid, categories = null, source = 'transaction') {
    const normalizedUid = uid || localStorage.getItem('wallet_last_uid') || 'guest';
    const monthKey = getBudgetProgressMonthKey();
    const next = {
        uid: normalizedUid,
        monthKey,
        filterVal: 'this_month',
        pending: true,
        at: Date.now(),
        source,
        categories: Array.isArray(categories) ? [...new Set(categories.map(item => String(item || '').toLowerCase()).filter(Boolean))] : []
    };
    console.log('[BudgetProgress] queued trigger', next);
    writeBudgetTrigger(normalizedUid, next);
}

function consumeBudgetThresholdNotificationTrigger(uid, categoryKey = null) {
    const trigger = readBudgetTrigger(uid);
    if (!trigger) return false;

    if (Array.isArray(trigger.categories) && trigger.categories.length && categoryKey) {
        if (!trigger.categories.includes(categoryKey)) return false;
        const remaining = trigger.categories.filter(item => item !== categoryKey);
        if (!remaining.length) {
            clearBudgetTrigger(uid);
        } else {
            writeBudgetTrigger(uid, { ...trigger, categories: remaining, at: Date.now() });
        }
        return true;
    }

    clearBudgetTrigger(uid);
    return true;
}

function readStoredBudgetProgress(uid, monthKey) {
    const savedUid = localStorage.getItem(BUDGET_PROGRESS_UID_KEY) || 'guest';
    const savedMonthKey = localStorage.getItem(BUDGET_PROGRESS_MONTH_KEY) || '';
    if ((uid || 'guest') !== savedUid || monthKey !== savedMonthKey) {
        return {
            needs: 0,
            wants: 0,
            savings: 0
        };
    }

    return {
        needs: roundBudgetPct(localStorage.getItem(BUDGET_PROGRESS_STORAGE_KEYS.needs)),
        wants: roundBudgetPct(localStorage.getItem(BUDGET_PROGRESS_STORAGE_KEYS.wants)),
        savings: roundBudgetPct(localStorage.getItem(BUDGET_PROGRESS_STORAGE_KEYS.savings))
    };
}

async function persistBudgetProgress(uid, monthKey, filterVal, snapshot) {
    const payload = {
        needs: roundBudgetPct(snapshot.needs),
        wants: roundBudgetPct(snapshot.wants),
        savings: roundBudgetPct(snapshot.savings)
    };
    const previous = readStoredBudgetProgress(uid, monthKey);
    const previousUid = localStorage.getItem(BUDGET_PROGRESS_UID_KEY) || 'guest';
    const previousMonthKey = localStorage.getItem(BUDGET_PROGRESS_MONTH_KEY) || '';
    const previousFilterVal = localStorage.getItem(BUDGET_PROGRESS_FILTER_KEY) || '';
    const localChanged = previousUid !== (uid || 'guest')
        || previousMonthKey !== monthKey
        || previousFilterVal !== (filterVal || 'this_month')
        || Math.abs(previous.needs - payload.needs) > 0.01
        || Math.abs(previous.wants - payload.wants) > 0.01
        || Math.abs(previous.savings - payload.savings) > 0.01;

    try {
        localStorage.setItem(BUDGET_PROGRESS_STORAGE_KEYS.needs, String(payload.needs));
        localStorage.setItem(BUDGET_PROGRESS_STORAGE_KEYS.wants, String(payload.wants));
        localStorage.setItem(BUDGET_PROGRESS_STORAGE_KEYS.savings, String(payload.savings));
        localStorage.setItem(BUDGET_PROGRESS_UID_KEY, uid || 'guest');
        localStorage.setItem(BUDGET_PROGRESS_MONTH_KEY, monthKey);
        localStorage.setItem(BUDGET_PROGRESS_FILTER_KEY, filterVal || 'this_month');
        console.log('[BudgetProgress] saved', { uid, monthKey, filterVal, payload });
    } catch (e) {
        console.warn('Failed to persist budget progress locally:', e);
    }

    if (!uid || !localChanged) return;

    try {
        await setDoc(doc(db, 'users', uid, 'config', BUDGET_PROGRESS_DOC_ID), {
            'needs-pct': payload.needs,
            'wants-pct': payload.wants,
            'savings-pct': payload.savings,
            monthKey,
            filterVal: filterVal || 'this_month',
            updatedAt: serverTimestamp()
        }, { merge: true });
    } catch (e) {
        console.warn('Failed to sync budget progress to Firestore:', e);
    }
}

// (2026-07-13) Suppress notifications while loading or over 100%; prev: fired
async function syncBudgetThresholdTransitionNotifications(uid, snapshot) {
    if (!snapshot || snapshot.filterVal !== 'this_month' || !snapshot.liveReady || window.isInitialLoading || !window.hasBudgetLiveData) return;

    const monthKey = String(snapshot.monthKey || getBudgetProgressMonthKey());
    if (monthKey !== getBudgetProgressMonthKey()) return;
    const current = {
        needs: roundBudgetPct(snapshot.needsPct),
        wants: roundBudgetPct(snapshot.wantsPct),
        savings: roundBudgetPct(snapshot.savingsPct)
    };
    const previous = readStoredBudgetProgress(uid, monthKey);

    console.log('[BudgetProgress] compare', { uid, monthKey, previous, current });

    const categoryMap = {
        needs: { label: 'Needs', current: snapshot.needsTotal, limit: snapshot.needsLimit },
        wants: { label: 'Wants', current: snapshot.wantsTotal, limit: snapshot.wantsLimit },
        savings: { label: 'Savings', current: snapshot.savingsThresholdTotal, limit: snapshot.savingsLimit }
    };

    // (2026-07-13) Skip threshold transitions if 100% already reached; prev: allowed repeat
    for (const [key, info] of Object.entries(categoryMap)) {
        const existingState = window.NotificationsEngine?.getBudgetThresholdState
            ? window.NotificationsEngine.getBudgetThresholdState(uid, key, monthKey)
            : 0;
        if (existingState >= 100) continue;

        const prevPct = Number(previous[key] || 0);
        const nextPct = Number(current[key] || 0);
        if (prevPct >= 100) continue;

        const threshold = [100, 90, 70].find(level => prevPct < level && nextPct >= level && level > existingState);
        if (!threshold) continue;

        const notificationKey = `threshold_${key}_${threshold}_${monthKey}`;
        const notifType = notificationKey;
        const meta = {
            action: 'open_budget_overview',
            category: key,
            thresholdPct: threshold,
            monthKey,
            notificationKey
        };

        let title = 'Heads up';
        let body = `Heads up: You've used 70% of your ${info.label} budget.`;
        if (threshold >= 100) {
            title = 'Limit Reached';
            body = `Red Alert: You've hit 100% of your ${info.label} budget!`;
        } else if (threshold >= 90) {
            title = 'Orange Alert';
            body = `Critical Level: Only P${Math.floor(info.limit - info.current).toLocaleString()} left for ${info.label}.`;
        }

        if (window.NotificationsEngine?.triggerNotification && uid) {
            await window.NotificationsEngine.triggerNotification(uid, title, body, notifType, meta);
        } else if (window.NotificationsEngine?.ensureStoredInAppNotification) {
            window.NotificationsEngine.ensureStoredInAppNotification(title, body, notifType, meta);
        }

        if (window.NotificationsEngine?.setBudgetThresholdState) {
            window.NotificationsEngine.setBudgetThresholdState(uid, key, monthKey, Math.max(existingState, threshold));
        }
    }

    await persistBudgetProgress(uid, monthKey, snapshot.filterVal, current);
}

function getNotifDedupKey(item = {}) {
    const goalGroup = getGoalNotifMeta(item);
    if (goalGroup) {
        return `goal:${goalGroup.goalId}:${goalGroup.milestone}:${goalGroup.cycle}`;
    }
    const meta = item?.meta || {};
    const key = meta.notificationKey || meta.dedupeKey || meta.remoteKey || '';
    if (key) return `key:${key}`;
    const category = String(meta.category || '');
    const threshold = Number(meta.thresholdPct || 0);
    const monthKey = String(meta.monthKey || '');
    const cycle = Number(meta.cycle || 0);
    if (category && threshold > 0 && monthKey) {
        return `threshold:${category}:${threshold}:${monthKey}:${cycle}`;
    }
    return `${item.type || 'general'}|${item.title || ''}|${item.body || item.message || ''}`;
}

function getLimitedNotificationItems(items = [], limitCount = 10) {
    try {
        return collapseGoalNotificationItems(
            collapseMonthlySummaryNotificationItems(
                collapseTuitionReminderNotificationItems(
                    collapseDailySummaryNotificationItems(
                        collapseThresholdNotificationItems(items)
                    )
                )
            )
        )
            .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0))
            .slice(0, limitCount);
    } catch (error) {
        console.warn('Notification collapse pipeline failed:', error);
        return (Array.isArray(items) ? items : [])
            .slice()
            .sort((a, b) => (b?.createdAtMs || 0) - (a?.createdAtMs || 0))
            .slice(0, limitCount);
    }
}

function formatNotifTimestamp(createdAtMs) {
    return new Date(createdAtMs).toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true
    });
}

export async function renderNotifications() {
    const list = document.getElementById('notification-list');
    if (!list) return;
    const uidForWatermark = window.auth?.currentUser?.uid || localStorage.getItem('wallet_last_uid') || 'guest';
    const clearWatermark = readNotifClearWatermark(uidForWatermark);
    const localFallbacks = getLocalFallbackNotifications()
        .filter(item => !isNotifOlderThanClear(item, clearWatermark))
        .filter(item => passesNotificationInstallEpoch(uidForWatermark, item.createdAtMs));
    const cachedRendered = readNotifRenderCache(uidForWatermark)
        .filter(item => !isNotifOlderThanClear(item, clearWatermark))
        .filter(item => passesNotificationInstallEpoch(uidForWatermark, item.createdAtMs));
    const immediateItems = getLimitedNotificationItems([...cachedRendered, ...localFallbacks], 30);

    if (immediateItems.length) {
        renderNotificationItemsIntoList(list, immediateItems);
    }

    if (!window.db || !window.auth.currentUser) {
        if (immediateItems.length) {
            return;
        }
        if (localFallbacks.length) {
            renderNotificationItemsIntoList(list, localFallbacks);
            writeNotifRenderCache(uidForWatermark, localFallbacks);
            return;
        }
        list.innerHTML = `
            <div class="empty-notifications">
                <i class="material-icons" style="font-size: 48px; color: #e2e8f0; margin-bottom: 12px;">cloud_off</i>
                <p>Not signed in. Connect to see notifications.</p>
            </div>
        `;
        return;
    }

    if (!immediateItems.length) {
        list.innerHTML = `
            <div class="notifications-loading">
                <div class="notifications-loading-spinner" aria-hidden="true"></div>
            </div>
        `;
    }

    try {
        const { collection, getDocs, query, orderBy, limit } = window;
        const uid = window.auth.currentUser.uid;
        if (window.NotificationsEngine?.syncStoredInAppNotifications) {
            await window.NotificationsEngine.syncStoredInAppNotifications(uid);
        }
        // Prevent immediate replay of older notifications right after user clears them.
        const shouldBackfill = !clearWatermark || (Date.now() - clearWatermark) > (60 * 1000);
        if (shouldBackfill && window.NotificationsEngine?.backfillNotificationsFromState) {
            await window.NotificationsEngine.backfillNotificationsFromState(uid);
        }
        const notifRef = collection(window.db, `users/${uid}/notifications`);
        let snap = null;
        try {
            const q = query(notifRef, orderBy('createdAt', 'desc'), limit(100));
            snap = await getDocs(q);
        } catch (orderedErr) {
            console.warn('Ordered notification fetch failed, retrying basic fetch:', orderedErr);
            snap = await getDocs(notifRef);
        }
        window.__notificationActionMap = {};

        const items = [];
        const remoteKeys = new Set();

        snap.forEach(docSnap => {
            const data = docSnap.data() || {};
            const createdAtMs = Number(data.createdAtMs || 0) || (data.createdAt?.toDate ? data.createdAt.toDate().getTime() : 0) || Date.now();
            if (!passesNotificationInstallEpoch(uid, createdAtMs)) return;
            const key = getNotifDedupKey(data);
            remoteKeys.add(key);
            const remoteItem = {
                id: docSnap.id,
                title: data.title || 'Notification',
                body: data.body || '',
                type: data.type || 'general',
                isRead: Boolean(data.isRead),
                createdAtMs,
                isLocalFallback: false,
                action: data.action || null,
                meta: data.meta || null
            };
            if (!isNotifOlderThanClear(remoteItem, clearWatermark)) {
                items.push(remoteItem);
            }
        });

        localFallbacks.forEach(item => {
            const key = getNotifDedupKey(item);
            if (!remoteKeys.has(key)) items.push(item);
        });

        if (items.length === 0) {
            list.innerHTML = `
                <div class="empty-notifications">
                    <i class="material-icons" style="font-size: 48px; color: #e2e8f0; margin-bottom: 12px;">notifications_none</i>
                    <p>Everything is up to date!</p>
                </div>
            `;
            return;
        }

        renderNotificationItemsIntoList(list, items);
        writeNotifRenderCache(uidForWatermark, items);

    } catch (e) {
        console.error('Failed to fetch notifications from Firestore:', e);
        const fallbackItems = getLocalFallbackNotifications().filter(item =>
            passesNotificationInstallEpoch(uidForWatermark, item.createdAtMs)
        );
        if (!fallbackItems.length) return;
        renderNotificationItemsIntoList(list, fallbackItems);
        writeNotifRenderCache(uidForWatermark, fallbackItems);
    }
}

function getNotifThresholdPct(data) {
    const metaPct = Number(data?.meta?.thresholdPct || 0);
    if (Number.isFinite(metaPct) && metaPct > 0) return metaPct;
    const title = String(data?.title || '').toLowerCase();
    const body = String(data?.body || data?.message || '').toLowerCase();
    if (title.includes('limit reached') || body.includes('100%')) return 100;
    if (title.includes('orange alert') || body.includes('critical level')) return 90;
    if (title.includes('heads up') || body.includes('70%')) return 70;
    return 0;
}

function getNotifIcon(dataOrType) {
    const data = (dataOrType && typeof dataOrType === 'object')
        ? dataOrType
        : { type: dataOrType };
    const thresholdPct = getNotifThresholdPct(data);
    if (thresholdPct >= 100) return 'error';
    const normalized = String(data?.type || '').toLowerCase();
    if (!normalized) return 'notifications';
    if (normalized.includes('goal') || normalized.includes('success')) return 'check_circle';
    if (normalized.includes('threshold') || normalized.includes('warning')) return 'warning';
    if (normalized.includes('velocity')) return 'speed';
    if (normalized.includes('recurring')) return 'event';
    if (normalized.includes('error')) return 'error';
    return 'notifications';
}

function getNotifTone(dataOrType) {
    const data = (dataOrType && typeof dataOrType === 'object')
        ? dataOrType
        : { type: dataOrType };
    const thresholdPct = getNotifThresholdPct(data);
    if (thresholdPct >= 100) return 'error';
    const normalized = String(data?.type || '').toLowerCase();
    if (!normalized) return 'general';
    if (normalized.includes('goal') || normalized.includes('success')) return 'success';
    if (normalized.includes('threshold') || normalized.includes('warning')) return 'warning';
    if (normalized.includes('error')) return 'error';
    if (normalized.includes('velocity') || normalized.includes('recurring') || normalized.includes('info') || normalized.includes('monthly')) return 'info';
    return 'general';
}

export function updateUnreadCount(markRead = false) {
    const badge = document.getElementById('unread-count');
    if (!badge) return;

    const localUnread = getLocalFallbackNotifications().filter(item => !item.isRead);
    const paintBadge = (count) => {
        badge.innerText = count;
        badge.style.display = count > 0 ? 'flex' : 'none';
    };

    // Paint local unread immediately so the red badge appears without waiting on Firestore.
    paintBadge(localUnread.length);

    if (!window.db || !window.auth?.currentUser || !window.collection || !window.getDocs || !window.query) {
        return;
    }

    (async () => {
        try {
            const uid = window.auth.currentUser.uid;
            
            // [FIX: 2026-04-10] REMOVED backfillNotificationsFromState call from here to prevent infinite recursion loop - Antigravity
            // Backfilling is now exclusively handled during initial load or when opening the notification center.
            /* 
            if (window.NotificationsEngine?.backfillNotificationsFromState) {
                await window.NotificationsEngine.backfillNotificationsFromState(uid);
            }
            */

            const notifRef = window.collection(window.db, `users/${uid}/notifications`);
            const snap = await window.getDocs(window.query(notifRef, window.orderBy('createdAt', 'desc'), window.limit(30)));
            const remoteItems = [];
            snap.forEach(docSnap => {
                const data = docSnap.data() || {};
                remoteItems.push({
                    id: docSnap.id,
                    title: data.title || 'Notification',
                    body: data.body || '',
                    type: data.type || 'general',
                    isRead: Boolean(data.isRead),
                    createdAtMs: Number(data.createdAtMs || 0) || (data.createdAt?.toDate ? data.createdAt.toDate().getTime() : 0) || Date.now(),
                    meta: data.meta || null
                });
            });

            const collapsedRemoteItems = getLimitedNotificationItems(remoteItems, 1000);
            const remoteUnread = collapsedRemoteItems.filter(item => !item.isRead).length;
            const remoteKeys = new Set(collapsedRemoteItems.map(item => getNotifDedupKey(item)));
            const uniqueLocalUnread = localUnread.filter(item => !remoteKeys.has(getNotifDedupKey(item))).length;
            const unreadCount = remoteUnread + uniqueLocalUnread;
            paintBadge(unreadCount);
        } catch (e) {
            paintBadge(localUnread.length);
        }
    })();
}

export function clearAllNotifications() {
    if (typeof window.markAllNotificationsRead === 'function') {
        window.markAllNotificationsRead();
    }
}

window.handleNotificationClick = async function(id) {
    await window.markNotifRead(id);
    toggleNotificationCenter();

    const notifMeta = window.__notificationActionMap?.[id] || {};
    const meta = notifMeta.meta || {};
    const action = meta.action || notifMeta.action?.type || notifMeta.action?.label || null;

    if (action === 'open_goal_edit' && meta.goalId) {
        const uid = window.auth?.currentUser?.uid;
        const openGoal = () => {
            if (window.GoalsView && typeof window.GoalsView.openGoalEdit === 'function') {
                window.GoalsView.openGoalEdit(meta.goalId);
                return;
            }
            if (uid && window.EditGoalView && typeof window.EditGoalView.open === 'function') {
                window.EditGoalView.open(uid, meta.goalId);
            }
        };

        if (typeof window.scrollToView === 'function') {
            window.scrollToView(3);
            window.setTimeout(openGoal, 360);
        } else {
            openGoal();
        }
    }
};

// Global Handlers
window.toggleNotifDropdown = (e, id) => {
    e.stopPropagation();
    document.querySelectorAll('.notif-dropdown.active').forEach(d => {
        if (d.id !== `notif-dropdown-${id}`) d.classList.remove('active');
    });
    const dropdown = document.getElementById(`notif-dropdown-${id}`);
    if (dropdown) dropdown.classList.toggle('active');
};

window.markNotifRead = async (id) => {
    if (String(id).startsWith('local-')) {
        const targetId = String(id).replace('local-', '');
        const items = getStoredLocalFallbackNotificationsRaw();
        writeLocalFallbackNotifications(items.map(item => String(item.id) === targetId ? { ...item, unread: false } : item));
        updateUnreadCount();
        if (document.getElementById('notification-center')?.classList.contains('active')) renderNotifications();
        return;
    }
    if (!window.auth.currentUser || !window.db) return;
    try {
        const uid = window.auth.currentUser.uid;
        const ref = window.doc(window.db, `users/${uid}/notifications`, id);
        await window.updateDoc(ref, { isRead: true });
        updateUnreadCount();
    } catch (e) { console.error("Error marking as read", e); }
};

window.markNotifUnread = async (id) => {
    if (String(id).startsWith('local-')) {
        const targetId = String(id).replace('local-', '');
        const items = getStoredLocalFallbackNotificationsRaw();
        writeLocalFallbackNotifications(items.map(item => String(item.id) === targetId ? { ...item, unread: true } : item));
        updateUnreadCount();
        if (document.getElementById('notification-center')?.classList.contains('active')) renderNotifications();
        window.closeAllNotifMenus();
        return;
    }
    if (!window.auth.currentUser || !window.db) return;
    try {
        const uid = window.auth.currentUser.uid;
        const ref = window.doc(window.db, `users/${uid}/notifications`, id);
        await window.updateDoc(ref, { isRead: false });
        window.closeAllNotifMenus();
        updateUnreadCount();
    } catch (e) { console.error("Error marking as unread", e); }
};

window.markAllNotificationsRead = async () => {
    const localItems = getStoredLocalFallbackNotificationsRaw();
    const hasLocalUnread = localItems.some(item => item?.unread !== false);
    if (hasLocalUnread) {
        writeLocalFallbackNotifications(localItems.map(item => ({ ...item, unread: false })));
    }

    if (window.auth?.currentUser && window.db && window.collection && window.getDocs && window.query && window.orderBy && window.limit && window.updateDoc && window.doc) {
        try {
            const uid = window.auth.currentUser.uid;
            const notifRef = window.collection(window.db, `users/${uid}/notifications`);
            const snap = await window.getDocs(window.query(notifRef, window.orderBy('createdAt', 'desc'), window.limit(100)));
            const unreadIds = [];
            snap.forEach(docSnap => {
                const data = docSnap.data() || {};
                if (!data.isRead) unreadIds.push(docSnap.id);
            });
            if (unreadIds.length) {
                await Promise.all(unreadIds.map(id => {
                    const ref = window.doc(window.db, `users/${uid}/notifications`, id);
                    return window.updateDoc(ref, { isRead: true });
                }));
            }
        } catch (e) {
            console.error("Error marking all notifications as read", e);
        }
    }

    updateUnreadCount();
    if (document.getElementById('notification-center')?.classList.contains('active')) {
        renderNotifications();
    }
};

window.deleteNotif = async (id) => {
    if (String(id).startsWith('local-')) {
        const targetId = String(id).replace('local-', '');
        const items = getStoredLocalFallbackNotificationsRaw().filter(item => String(item.id) !== targetId);
        writeLocalFallbackNotifications(items);
        updateUnreadCount();
        if (document.getElementById('notification-center')?.classList.contains('active')) renderNotifications();
        window.closeAllNotifMenus();
        return;
    }
    if (!window.auth.currentUser || !window.db) return;
    try {
        const uid = window.auth.currentUser.uid;
        const ref = window.doc(window.db, `users/${uid}/notifications`, id);
        await window.deleteDoc(ref);
        window.closeAllNotifMenus();
        updateUnreadCount();
    } catch (e) { console.error("Error deleting notification", e); }
};

window.closeAllNotifMenus = () => {
    document.querySelectorAll('.notif-dropdown.active').forEach(d => d.classList.remove('active'));
};

// (2026-07-13) Preloader skeletons for insights and full lock, prev unlocked
window.isInitialLoading = true;
window.hasCompletedPreload = false;
if (document.body) document.body.classList.add('app-preload-locked');

// (2026-07-13) Atomic preload unlock for all components, prev re-entered loop
export function finishInitialPreload() {
    if (window.hasCompletedPreload) return;
    window.isInitialLoading = false;
    window.hasCompletedPreload = true;
    if (document.body) document.body.classList.remove('app-preload-locked');
    setupFastPath();
    if (typeof updateInsightCards === 'function') {
        updateInsightCards(window.allTxns);
    }
    if (typeof updateTripleProgressBar === 'function') {
        updateTripleProgressBar();
    }
    if (Array.isArray(window.allTxns)) {
        rehydrateDashboardFromCurrentTxns();
        requestAnimationFrame(() => {
            const summaryTotalEl = document.getElementById('summary-total');
            if (summaryTotalEl && summaryTotalEl.querySelector('.skeleton')) {
                rehydrateDashboardFromCurrentTxns();
            }
        });
    }
}
window.finishInitialPreload = finishInitialPreload;

export function initUI() {
    log('Initializing UI Engine...');
    initKeyboardViewportBridge();
    
    if (!window.hasCompletedPreload) {
        window.isInitialLoading = true;
        if (document.body) document.body.classList.add('app-preload-locked');
        updateProfileUI(null);
        updateBalanceCardsUI(null);
        updateInsightCards(null);
    }

    // Notifications Bridging (Internal - initUI still handles some setup)
    updateUnreadCount();

    // Listen for new notifications
    window.addEventListener('notification-created', () => {
        updateUnreadCount();
        const syncUid = window.auth?.currentUser?.isAnonymous
            ? null
            : (window.auth?.currentUser?.uid || localStorage.getItem('wallet_last_uid'));
        if (syncUid && window.NotificationsEngine?.syncStoredInAppNotifications) {
            window.NotificationsEngine.syncStoredInAppNotifications(syncUid).catch((err) => {
                console.warn('Deferred notification sync failed:', err);
            });
        }
        if (document.getElementById('notification-center')?.classList.contains('active')) {
            window.requestAnimationFrame(() => {
                renderNotifications();
            });
            window.setTimeout(() => {
                if (document.getElementById('notification-center')?.classList.contains('active')) {
                    renderNotifications();
                }
            }, 80);
        }
        const bell = document.getElementById('notification-bell');
        if (bell) {
            bell.style.animation = 'none';
            void bell.offsetWidth; 
            bell.style.animation = 'ptrSpin 0.5s ease'; // Quick scale/viggle
        }
    });

    // Initial unread check
    updateUnreadCount();

    setTimeout(() => {
        try { checkDailySummary(); } catch (error) { console.warn('Initial daily summary check failed:', error); }
    }, 1400);

    // 1. Restore Profile from Cache (Instant UI)
    if (window.NavState) {
        window.NavState.loadProfile();
    }

    // 2. Populate Previous 3 Months in filter
    populateMonthFilter();
    if (typeof window.populateBudgetMonthFilter === 'function') {
        window.populateBudgetMonthFilter();
    }

    // Safety fallback timeout to unlock preloader if network is slow
    setTimeout(() => {
        if (window.isInitialLoading) {
            finishInitialPreload();
        }
    }, 3000);
}

function populateMonthFilter() {
    const chartFilter = document.getElementById('chart-filter');
    if (chartFilter) {
        const now = new Date();
        const last15Option = chartFilter.querySelector('option[value="last_15"]');
        if (!last15Option) return;

        // Generate previous 3 months
        for (let i = 3; i >= 1; i--) {
            const date = new Date(now.getFullYear(), now.getMonth() - i, 1);
            const monthName = date.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
            const monthValue = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
            
            // Avoid duplicates
            if (chartFilter.querySelector(`option[value="${monthValue}"]`)) continue;

            const option = document.createElement('option');
            option.value = monthValue;
            option.textContent = monthName;
            last15Option.insertAdjacentElement('afterend', option);
        }

        const persistedValue = getStoredDashboardMonthSelection();
        if (persistedValue && chartFilter.querySelector(`option[value="${persistedValue}"]`)) {
            chartFilter.value = persistedValue;
        }
    }
}

function setupFastPath() {
    const lastUid = localStorage.getItem('wallet_last_uid');
    const cachedAccounts = localStorage.getItem('wallet_accounts');
    const cachedCurrent = localStorage.getItem('wallet_current_account');
    const cachedBalances = localStorage.getItem('wallet_cached_balances');
    
    if (lastUid && cachedAccounts && cachedCurrent) {
        console.log('⚡ Fast Path: Rendering from cache...');
        try {
            const accounts = JSON.parse(cachedAccounts);
            
            if (cachedBalances) {
                try {
                    const balances = JSON.parse(cachedBalances);
                    accounts.forEach(acc => {
                        if (balances[acc.id] !== undefined) {
                            acc.balance = balances[acc.id];
                        }
                    });
                } catch(e) { console.warn('Balance cache error', e); }
            }
            
            window.walletAccounts = accounts;
            window.currentAccount = cachedCurrent;
            
            if (window.updateAccountSwitcherUI) window.updateAccountSwitcherUI(accounts);
            if (window.updateBalanceCardsUI) window.updateBalanceCardsUI(accounts);
            if (window.applyAccountTheme) window.applyAccountTheme(cachedCurrent, accounts);
            
            import('./app-data.js').then(async (m) => {
                try {
                    window.fastPathTriggered = true;
                    if (m.loadData) await m.loadData(lastUid);
                } catch (error) {
                    window.fastPathTriggered = false;
                    console.warn('Fast path loadData failed', error);
                }
            }).catch((error) => {
                window.fastPathTriggered = false;
                console.warn('Fast path import failed', error);
            });
        } catch(e) { console.warn('Fast path failed', e); }
    }
}

// LEGACY BRIDGING (Final Export to Global Scope)
function bridgeGlobals() {
    console.log('🌐 Bridging exports to global scope...');
    window.__useModuleWalletSwitcher = true;
    window.updateAccountSwitcherUI = updateAccountSwitcherUI;
    window.updateBalanceCardsUI = updateBalanceCardsUI;
    window.scrollToActiveCard = scrollToActiveCard;
    window.updateProfileUI = updateProfileUI;
    window.__appUiUpdateBalanceToThisMonth = updateBalanceToThisMonth;
    window.__appUiUpdateInsightCards = updateInsightCards;
    window.updateBalanceToThisMonth = updateBalanceToThisMonth;
    window.updateInsightCards = updateInsightCards;
    window.handleLocalModeNudge = handleLocalModeNudge;
    window.switchAccount = switchAccount;
    window.updateUnreadCount = updateUnreadCount;
    window.toggleNotificationCenter = toggleNotificationCenter;
    window.clearAllNotifications = clearAllNotifications;
    window.applyAccountTheme = applyAccountTheme;
    window.applyUserView = applyUserView;
    window.applyTheme = applyTheme;
    window.setupAccountSwitcher = setupAccountSwitcher;
    window.updateHeaderIcon = updateHeaderIcon;
    window.holdBudgetWidgetForAccountSwitch = holdBudgetWidgetForAccountSwitch;
    window.releaseBudgetWidgetAfterAccountSwitch = releaseBudgetWidgetAfterAccountSwitch;
    window.__appUiUpdateBalanceToThisMonth = updateBalanceToThisMonth;
    window.__appUiUpdateInsightCards = updateInsightCards;
    window.updateBalanceToThisMonth = updateBalanceToThisMonth;
    window.updateInsightCards = updateInsightCards;
    window.initPrivacyLock = initPrivacyLock;
    window.tryBiometricUnlock = tryBiometricUnlock;
    window.drawCashFlowChart = drawCashFlowChart;
    window.checkDailySummary = checkDailySummary;
    window.toggleProfileDropdown = toggleProfileDropdown;
    window.getMerchantDisplay = getMerchantDisplay;
    window.displayCategoryName = displayCategoryName;
    window.renderHistory = renderHistoryClean;
    window.drawPieChart = drawPieChart;
    window.updateAISummary = updateAISummary;
    window.updateTripleProgressBar = updateTripleProgressBar;
window.toggleBudgetView = function() {
        const current = localStorage.getItem('budget_view_mode') || 'bars';
        const next = current === 'bars' ? 'donut' : 'bars';
        localStorage.setItem('budget_view_mode', next);
        updateTripleProgressBar();
        triggerHaptic('medium');
};
window.forceBudgetNotificationCheck = forceBudgetNotificationCheck;
window.queueBudgetThresholdNotificationTrigger = queueBudgetThresholdNotificationTrigger;
 
    window.animateNumber = animateNumber;

    // (2026-07-13) Custom floating dropdown system for mobile APK & web; prev: native select
    function upgradeSelectToCustomDropdown(selectEl) {
        if (!selectEl || selectEl.dataset.customDropdownUpgraded === 'true') {
            if (selectEl && selectEl.__syncCustomDropdown) {
                selectEl.__syncCustomDropdown();
            }
            return;
        }

        selectEl.dataset.customDropdownUpgraded = 'true';
        const initialStyle = selectEl.style.cssText || '';
        selectEl.classList.add('custom-select-hidden');
        selectEl.style.cssText = 'display: none !important; visibility: hidden !important; position: absolute !important; opacity: 0 !important; pointer-events: none !important; width: 0 !important; height: 0 !important; margin: 0 !important; padding: 0 !important;';

        // (2026-07-13) Assign unique per-select classes to wrapper, trigger, menu; prev: generic classes
        const selectId = selectEl.id || '';
        const wrapperIdClass = selectId ? `custom-dropdown-${selectId}` : '';
        const triggerIdClass = selectId ? `custom-dropdown-trigger-${selectId}` : '';
        const menuIdClass = selectId ? `custom-dropdown-menu-${selectId}` : '';

        const wrapper = document.createElement('div');
        wrapper.className = `custom-dropdown-wrapper ${wrapperIdClass}`.trim();
        if (selectEl.id) wrapper.dataset.forSelect = selectEl.id;

        const trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.className = `custom-dropdown-trigger ${triggerIdClass} ${selectEl.className || ''}`.replace('custom-select-hidden', '').trim();
        if (initialStyle) trigger.style.cssText = initialStyle.replace(/display\s*:\s*none/gi, '');

        const labelSpan = document.createElement('span');
        labelSpan.className = 'custom-dropdown-label';

        const arrowIcon = document.createElement('i');
        arrowIcon.className = 'material-icons custom-dropdown-arrow';
        arrowIcon.innerText = 'expand_more';

        trigger.appendChild(labelSpan);
        trigger.appendChild(arrowIcon);

        const menu = document.createElement('div');
        menu.className = `custom-dropdown-menu ${menuIdClass}`.trim();

        wrapper.appendChild(trigger);
        wrapper.appendChild(menu);

        if (selectEl.parentNode) {
            selectEl.parentNode.insertBefore(wrapper, selectEl);
        }

        // (2026-07-13) Move select inside wrapper and hide; prev: select remained outside sibling
        wrapper.appendChild(selectEl);
        selectEl.style.cssText = 'display: none !important; visibility: hidden !important; position: absolute !important; top: -9999px !important; left: -9999px !important; width: 0 !important; height: 0 !important; opacity: 0 !important; pointer-events: none !important;';

        const syncMenuOptions = () => {
            menu.innerHTML = '';
            const options = Array.from(selectEl.options || []);
            const selectedOpt = (selectEl.selectedIndex >= 0 ? selectEl.options[selectEl.selectedIndex] : null) || options[0];
            labelSpan.innerText = selectedOpt ? selectedOpt.text : '';

            options.forEach((opt) => {
                const optDiv = document.createElement('div');
                optDiv.className = `custom-dropdown-option ${opt.value === selectEl.value ? 'selected' : ''}`;
                optDiv.innerText = opt.text;
                optDiv.dataset.value = opt.value;

                optDiv.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const newValue = opt.value;
                    const newText = opt.text;

                    // (2026-07-13) Step 1 instant: visual select + close; prev: fired change immediately causing lag
                    menu.querySelectorAll('.custom-dropdown-option').forEach(d => d.classList.remove('selected'));
                    optDiv.classList.add('selected');
                    labelSpan.innerText = newText;
                    wrapper.classList.remove('open');

                    // (2026-07-13) Step 2 deferred: dispatch change after browser paints; prev: fired inline
                    if (selectEl.value !== newValue) {
                        selectEl.value = newValue;
                        requestAnimationFrame(() => requestAnimationFrame(() => {
                            selectEl.dispatchEvent(new Event('change', { bubbles: true }));
                            selectEl.dispatchEvent(new Event('input', { bubbles: true }));
                        }));
                    }
                });

                menu.appendChild(optDiv);
            });
        };

        selectEl.__syncCustomDropdown = syncMenuOptions;
        syncMenuOptions();

        trigger.addEventListener('click', (e) => {
            e.stopPropagation();
            const isOpen = wrapper.classList.contains('open');
            document.querySelectorAll('.custom-dropdown-wrapper.open').forEach(w => {
                if (w !== wrapper) w.classList.remove('open');
            });

            if (!isOpen) {
                syncMenuOptions();
                // (2026-07-13) Reset scroll to top on open; prev: retained previous scroll position
                menu.scrollTop = 0;
                wrapper.classList.add('open');

                const rect = trigger.getBoundingClientRect();
                const spaceBelow = window.innerHeight - rect.bottom;
                if (spaceBelow < 220 && rect.top > 220) {
                    wrapper.classList.add('open-upwards');
                } else {
                    wrapper.classList.remove('open-upwards');
                }
            } else {
                wrapper.classList.remove('open');
            }
        });

        try {
            const observer = new MutationObserver(() => {
                syncMenuOptions();
            });
            observer.observe(selectEl, { childList: true, subtree: true, attributes: true });
        } catch (e) {}

        selectEl.addEventListener('change', () => {
            syncMenuOptions();
        });
    }

    function initCustomDropdowns(root = document) {
        if (!root || typeof root.querySelectorAll !== 'function') return;
        const selects = root.querySelectorAll('select');
        selects.forEach((sel) => upgradeSelectToCustomDropdown(sel));
    }

    // (2026-07-13) Auto-upgrade all current and future select elements dynamically; prev: static DOMContentLoaded only
    try {
        const bodyObserver = new MutationObserver((mutations) => {
            let shouldInit = false;
            mutations.forEach((m) => {
                m.addedNodes.forEach((node) => {
                    if (node.nodeType === 1) {
                        if (node.tagName === 'SELECT' || (node.querySelectorAll && node.querySelectorAll('select').length > 0)) {
                            shouldInit = true;
                        }
                    }
                });
            });
            if (shouldInit) initCustomDropdowns();
        });
        if (document.body) {
            bodyObserver.observe(document.body, { childList: true, subtree: true });
        } else {
            document.addEventListener('DOMContentLoaded', () => {
                if (document.body) bodyObserver.observe(document.body, { childList: true, subtree: true });
            });
        }
    } catch (e) {}

    document.addEventListener('click', (e) => {
        if (!e.target || !e.target.closest || !e.target.closest('.custom-dropdown-wrapper')) {
            document.querySelectorAll('.custom-dropdown-wrapper.open').forEach(w => {
                w.classList.remove('open');
            });
        }
    });

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => initCustomDropdowns());
    } else {
        initCustomDropdowns();
    }

    window.initCustomDropdowns = initCustomDropdowns;
    window.upgradeSelectToCustomDropdown = upgradeSelectToCustomDropdown;

    console.log('✅ Global bridge complete.');
    // If cached/live txns landed before app-ui finished wiring globals, paint the dashboard now.
    if (Array.isArray(window.allTxns)) {
        rehydrateDashboardFromCurrentTxns();
    }
    // (2026-07-13) Clean up setTimeout block for custom dropdowns and progress bar update; prev: stray closing bracket syntax error
    setTimeout(() => {
        initCustomDropdowns();
        if (typeof window.updateTripleProgressBar === 'function') window.updateTripleProgressBar();
        if (typeof window.updateInsightCards === 'function') window.updateInsightCards(window.allTxns);
    }, 500);
}

// Run bridging immediately
bridgeGlobals();
