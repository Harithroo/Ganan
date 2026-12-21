if ('serviceWorker' in navigator) {
    window.addEventListener('load', async () => {
        try {
            // Only reload on controller change when an older worker was already in control.
            // On first install, clients.claim() also fires controllerchange; reloading then
            // would throw away whatever the user just started typing.
            const hadController = !!navigator.serviceWorker.controller;
            navigator.serviceWorker.addEventListener('controllerchange', () => {
                if (!hadController || window.__gananSwReloading) return;
                window.__gananSwReloading = true;
                window.location.reload();
            });

            const registration = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });

            if (registration.waiting) {
                registration.waiting.postMessage({ type: 'SKIP_WAITING' });
            }

            registration.addEventListener('updatefound', () => {
                const installing = registration.installing;
                if (!installing) return;
                installing.addEventListener('statechange', () => {
                    if (installing.state === 'installed' && registration.waiting) {
                        registration.waiting.postMessage({ type: 'SKIP_WAITING' });
                    }
                });
            });

            // Ask the browser to check for an updated service worker on each load.
            registration.update().catch(() => {});
        } catch (err) {
            console.error('Service Worker registration failed:', err);
        }
    });
}

const STORAGE_KEYS = {
    sessions: 'ganan_sessions',
    activeSessionId: 'ganan_activeSessionId',
    localActiveSessionId: 'ganan_local_activeSessionId',
    remoteActiveSessionId: 'ganan_remote_activeSessionId',
    legacyPeople: 'ganan_people',
    legacyExpenses: 'ganan_expenses',
    legacyConversions: 'ganan_conversions',
    legacySmartSettlement: 'ganan_smartSettlement',
    legacyCollectorPerson: 'ganan_collectorPerson',
    remoteCache: 'ganan_remote_cache'
};

const FIREBASE_CONFIG = window.GANAN_FIREBASE_CONFIG || window.firebaseConfig || null;
const FIRESTORE_COLLECTIONS = {
    users: 'users',
    sessions: 'sessions',
    people: 'people',
    expenses: 'expenses',
    // Public, read-only copies of sessions for view-only links (shares/{token}), and the
    // private record of which session each token belongs to (shareKeys/{token}).
    shares: 'shares',
    shareKeys: 'shareKeys'
};

// The id the viewer gives to the one session it shows.
const VIEW_SESSION_ID = 'view';
// Pages a view-only visitor can't use.
const VIEW_ONLY_BLOCKED_PAGES = new Set(['add-expense', 'account', 'sessions']);

const EPSILON = 0.01;
const BASE_CURRENCY = 'LKR';
const currencyFormatter = new Intl.NumberFormat('en-LK', {
    style: 'currency',
    currency: BASE_CURRENCY,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
});

const currencyFormatters = new Map();
function formatMoney(amount, currency) {
    const normalized = normalizeCurrency(currency);
    if (normalized === BASE_CURRENCY) return currencyFormatter.format(amount);

    if (!currencyFormatters.has(normalized)) {
        try {
            currencyFormatters.set(
                normalized,
                new Intl.NumberFormat('en', {
                    style: 'currency',
                    currency: normalized,
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2
                })
            );
        } catch (error) {
            currencyFormatters.set(normalized, null);
        }
    }

    const formatter = currencyFormatters.get(normalized);
    if (!formatter) return `${normalized} ${Number(amount).toFixed(2)}`;
    return formatter.format(amount);
}

function normalizeCurrency(code) {
    const normalized = String(code || '').trim().toUpperCase();
    if (!normalized) return BASE_CURRENCY;
    return normalized;
}

/** JSON.stringify with object keys sorted, so data read back from Firestore (which
 * returns map keys in sorted order) compares equal to the same data held locally. */
function stableStringify(value) {
    return JSON.stringify(value, (key, val) => {
        if (val && typeof val === 'object' && !Array.isArray(val)) {
            return Object.keys(val)
                .sort()
                .reduce((sorted, name) => {
                    sorted[name] = val[name];
                    return sorted;
                }, {});
        }
        return val;
    });
}

function roundMoney(value) {
    return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/** An unguessable token for a view-only link (about 128 bits, URL-safe). */
function generateShareToken() {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    }
    return generateId('').replace(/[^A-Za-z0-9]/g, '');
}

/** A short fingerprint of a string (not for security; only to tell versions apart). */
function hashString(text) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 2654435761);
        h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

function generateId(prefix) {
    const safePrefix = prefix ? `${prefix}_` : '';
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `${safePrefix}${crypto.randomUUID()}`;
    }
    return `${safePrefix}${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

const PAGE_IDS = ['home', 'account', 'people', 'sessions', 'add-expense', 'conversions', 'expenses', 'balances', 'settlements'];
const MORE_PAGES = new Set(['settlements', 'people', 'conversions', 'sessions', 'account']);
let currentPageId = 'home';

function showPage(pageId, { push = true } = {}) {
    let target = PAGE_IDS.includes(pageId) ? pageId : 'home';
    if (typeof app !== 'undefined' && app.viewOnly && VIEW_ONLY_BLOCKED_PAGES.has(target)) target = 'home';
    const changed = target !== currentPageId;
    currentPageId = target;

    document.querySelectorAll('.page').forEach((page) => {
        page.classList.toggle('active', page.id === target);
    });

    document.querySelectorAll('.nav-btn[data-page]').forEach((button) => {
        const isActive = button.getAttribute('data-page') === target;
        button.classList.toggle('active', isActive);
        if (isActive) {
            button.setAttribute('aria-current', 'page');
        } else {
            button.removeAttribute('aria-current');
        }
    });

    const moreBtn = document.getElementById('moreBtn');
    if (moreBtn) moreBtn.classList.toggle('active', MORE_PAGES.has(target));

    closeMenu();
    if (typeof app !== 'undefined') app.closeSessionMenu();

    if (push && changed) {
        try {
            const url = new URL(window.location.href);
            url.hash = target === 'home' ? '' : target;
            window.history.pushState({ page: target }, '', `${url.pathname}${url.search}${url.hash}`);
        } catch {}
    }

    if (changed) {
        window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
        if (typeof app !== 'undefined' && typeof app.onPageShown === 'function') {
            app.onPageShown(target);
        }
    }
}

function getPageFromHash() {
    const hash = String(window.location.hash || '').replace(/^#\/?/, '');
    return PAGE_IDS.includes(hash) ? hash : null;
}

function toggleMenu() {
    const sheet = document.getElementById('moreSheet');
    if (!sheet) return;
    if (sheet.classList.contains('open')) {
        closeMenu();
    } else {
        openMenu();
    }
}

function openMenu() {
    const sheet = document.getElementById('moreSheet');
    const backdrop = document.getElementById('moreBackdrop');
    const moreBtn = document.getElementById('moreBtn');
    if (!sheet) return;
    if (typeof app !== 'undefined') app.closeSessionMenu();
    sheet.classList.add('open');
    if (backdrop) backdrop.hidden = false;
    if (moreBtn) moreBtn.setAttribute('aria-expanded', 'true');
    const firstItem = sheet.querySelector('.nav-btn');
    if (firstItem) firstItem.focus({ preventScroll: true });
}

function closeMenu() {
    const sheet = document.getElementById('moreSheet');
    const backdrop = document.getElementById('moreBackdrop');
    const moreBtn = document.getElementById('moreBtn');
    if (!sheet) return;
    const wasOpen = sheet.classList.contains('open');
    sheet.classList.remove('open');
    if (backdrop) backdrop.hidden = true;
    if (moreBtn) moreBtn.setAttribute('aria-expanded', 'false');
    if (wasOpen && moreBtn && document.activeElement && sheet.contains(document.activeElement)) {
        moreBtn.focus({ preventScroll: true });
    }
}

function isMenuOpen() {
    return !!document.getElementById('moreSheet')?.classList.contains('open');
}

/**
 * Lightweight, non-blocking notification. Replaces alert() for feedback so the
 * flow is not interrupted on mobile.
 */
function toast(message, { type = 'info', duration, action } = {}) {
    const region = document.getElementById('toastRegion');
    if (!region) {
        console.log(`[${type}] ${message}`);
        return;
    }

    const element = document.createElement('div');
    element.className = `toast toast-${type}`;
    element.setAttribute('role', type === 'error' ? 'alert' : 'status');

    const text = document.createElement('span');
    text.textContent = String(message || '');
    element.appendChild(text);

    let timer = null;
    const dismiss = () => {
        if (timer) clearTimeout(timer);
        element.classList.add('leaving');
        setTimeout(() => element.remove(), 220);
    };

    if (action?.label && typeof action.onClick === 'function') {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'toast-action';
        button.textContent = action.label;
        button.addEventListener('click', () => {
            dismiss();
            action.onClick();
        });
        element.appendChild(button);
    }

    while (region.children.length >= 3) {
        region.firstElementChild.remove();
    }
    region.appendChild(element);

    const ms = duration ?? (type === 'error' ? 5500 : action ? 4500 : 2800);
    timer = setTimeout(dismiss, ms);
}

function avatarHue(name) {
    const text = String(name || '');
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) {
        hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    }
    return hash % 360;
}

function initials(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    if (parts.length === 1) return Array.from(parts[0]).slice(0, 2).join('');
    return `${Array.from(parts[0])[0]}${Array.from(parts[parts.length - 1])[0]}`;
}

function formatRelativeDate(timestamp) {
    const value = Number(timestamp);
    if (!Number.isFinite(value) || value <= 0) return '';
    const date = new Date(value);
    const now = new Date();
    const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diffDays = Math.round((startOfDay(now) - startOfDay(date)) / 86400000);
    if (diffDays === 0) return 'Today';
    if (diffDays === 1) return 'Yesterday';
    const sameYear = date.getFullYear() === now.getFullYear();
    return date.toLocaleDateString(undefined, sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
}

const FRIENDLY_AUTH_ERRORS = {
    'auth/invalid-email': 'That email address looks invalid.',
    'auth/missing-email': 'Enter your email address.',
    'auth/user-not-found': 'No account found with that email. Try "Create account".',
    'auth/wrong-password': 'Incorrect email or password.',
    'auth/invalid-credential': 'Incorrect email or password.',
    'auth/invalid-login-credentials': 'Incorrect email or password.',
    'auth/email-already-in-use': 'An account with this email already exists. Try logging in.',
    'auth/weak-password': 'Password must be at least 6 characters.',
    'auth/missing-password': 'Enter your password.',
    'auth/too-many-requests': 'Too many attempts. Please wait a moment and try again.',
    'auth/network-request-failed': 'Network error. Check your connection and try again.',
    'auth/user-disabled': 'This account has been disabled.',
    'auth/unauthorized-domain':
        'This domain is not authorized for sign-in. In Firebase Console > Authentication > Settings > Authorized domains, add this host.',
    'auth/api-key-not-valid': 'Firebase API key is blocked for this domain. Update the API key restrictions in Google Cloud Console.'
};

function friendlyAuthError(error, fallback = 'Something went wrong. Please try again.') {
    const code = error?.code;
    if (code && FRIENDLY_AUTH_ERRORS[code]) return FRIENDLY_AUTH_ERRORS[code];
    return error?.message || fallback;
}

const app = {
    firebaseApp: null,
    auth: null,
    db: null,
    currentUser: null,
    authReady: false,
    syncingSession: false,
    sessionsUnsubscribe: null,
    activeSessionUnsubscribe: null,
    pendingSaveTimer: null,
    joiningSessionId: null,
    uploadingLocalSessions: false,
    loadingFromRemote: false,
    latestSessionPayloadSignature: '',
    remoteReady: false,
    pendingActiveSessionId: null,
    loadedSessionId: null,
    // uid of the account whose synced sessions are in `sessions` (null when showing this device's local sessions).
    sessionsOwnerUid: null,
    // The active session's data as last loaded from or written to Firestore, used to merge
    // concurrent changes item by item.
    syncBase: null,
    sessionSyncRetryTimer: null,
    sessionSyncRetryCount: 0,
    mirrorSyncChain: Promise.resolve(),
    mirrorReconciledSessions: new Set(),
    lastRemoteCacheSerialized: '',
    expenseDrag: null,
    expenseListRenderPending: false,
    // View-only link visitor (opened ?view=<token>): shows that link's read-only copy and
    // never writes anything.
    viewOnly: false,
    viewShareToken: null,
    viewShareStatus: 'loading', // loading | ready | missing | error
    viewShareUnsubscribe: null,
    viewShareRetryTimer: null,
    viewShareRetryCount: 0,
    // Members: keeping view-only copies up to date.
    viewSharePublishTimer: null,
    viewSharePublishChain: Promise.resolve(),
    viewSharePublished: new Map(),
    viewShareBusy: false,
    expenseSearch: '',
    sessions: [],
    activeSessionId: null,
    people: [],
    expenses: [],
    conversions: [],
    balances: {},
    expandedBalances: {},
    editingExpenseId: null,
    smartSettlement: true,
    collectorPerson: null,
    fxAllocationsContextKey: null,
    conversionAllocationsContextKey: null,
    invitePersonModalResolver: null,
    invitePersonModalPreviousFocus: null,

    elements: {},

    initElements() {
        this.elements = {
            personInput: document.getElementById('personInput'),
            peopleList: document.getElementById('peopleList'),
            payerSelect: document.getElementById('payerSelect'),
            expenseCurrencyInput: document.getElementById('expenseCurrencyInput'),
            amountInput: document.getElementById('amountInput'),
            descriptionInput: document.getElementById('descriptionInput'),
            beneficiariesContainer: document.getElementById('beneficiariesContainer'),
            expenseForm: document.getElementById('expenseForm'),
            submitExpenseBtn: document.getElementById('submitExpenseBtn'),
            cancelEditBtn: document.getElementById('cancelEditBtn'),
            fxGroup: document.getElementById('fxGroup'),
            fxMethodSelect: document.getElementById('fxMethodSelect'),
            fxManualGroup: document.getElementById('fxManualGroup'),
            fxRateInput: document.getElementById('fxRateInput'),
            fxAllocationsGroup: document.getElementById('fxAllocationsGroup'),
            fxAutoFillBtn: document.getElementById('fxAutoFillBtn'),
            fxClearAllocationsBtn: document.getElementById('fxClearAllocationsBtn'),
            fxAllocationsContainer: document.getElementById('fxAllocationsContainer'),
            fxPreviewGroup: document.getElementById('fxPreviewGroup'),
            fxBasePreview: document.getElementById('fxBasePreview'),
            fxRatePreview: document.getElementById('fxRatePreview'),
            expenseListContainer: document.getElementById('expenseListContainer'),
            balancesContainer: document.getElementById('balancesContainer'),
            settlementsContainer: document.getElementById('settlementsContainer'),
            smartSettlementToggle: document.getElementById('smartSettlementToggle'),
            collectorGroup: document.getElementById('collectorGroup'),
            collectorSelect: document.getElementById('collectorSelect'),
            modeIndicator: document.getElementById('modeIndicator'),
            statPeople: document.getElementById('statPeople'),
            statExpenses: document.getElementById('statExpenses'),
            statTotal: document.getElementById('statTotal'),
            conversionForm: document.getElementById('conversionForm'),
            conversionPersonSelect: document.getElementById('conversionPersonSelect'),
            conversionFromAmount: document.getElementById('conversionFromAmount'),
            conversionFromCurrency: document.getElementById('conversionFromCurrency'),
            conversionToAmount: document.getElementById('conversionToAmount'),
            conversionToCurrency: document.getElementById('conversionToCurrency'),
            conversionNoteInput: document.getElementById('conversionNoteInput'),
            conversionFundingGroup: document.getElementById('conversionFundingGroup'),
            conversionFundingMethodSelect: document.getElementById('conversionFundingMethodSelect'),
            conversionManualGroup: document.getElementById('conversionManualGroup'),
            conversionFromRateToLkrInput: document.getElementById('conversionFromRateToLkrInput'),
            conversionAllocationsGroup: document.getElementById('conversionAllocationsGroup'),
            conversionAutoFillBtn: document.getElementById('conversionAutoFillBtn'),
            conversionClearAllocationsBtn: document.getElementById('conversionClearAllocationsBtn'),
            conversionAllocationsContainer: document.getElementById('conversionAllocationsContainer'),
            conversionPreviewGroup: document.getElementById('conversionPreviewGroup'),
            conversionCostPreview: document.getElementById('conversionCostPreview'),
            conversionRatePreview: document.getElementById('conversionRatePreview'),
            holdingsContainer: document.getElementById('holdingsContainer'),
            conversionListContainer: document.getElementById('conversionListContainer'),
            sessionSelect: document.getElementById('sessionSelect'),
            newSessionNameInput: document.getElementById('newSessionNameInput'),
            createSessionBtn: document.getElementById('createSessionBtn'),
            renameSessionNameInput: document.getElementById('renameSessionNameInput'),
            renameSessionBtn: document.getElementById('renameSessionBtn'),
            deleteSessionBtn: document.getElementById('deleteSessionBtn'),
            sessionSummaryContainer: document.getElementById('sessionSummaryContainer'),
            memberManagementGroup: document.getElementById('memberManagementGroup'),
            memberListContainer: document.getElementById('memberListContainer'),
            sessionMetaText: document.getElementById('sessionMetaText'),
            authStatusText: document.getElementById('authStatusText'),
            authSignedOutView: document.getElementById('authSignedOutView'),
            authSignedInView: document.getElementById('authSignedInView'),
            authUserText: document.getElementById('authUserText'),
            authEmailInput: document.getElementById('authEmailInput'),
            authPasswordInput: document.getElementById('authPasswordInput'),
            loginBtn: document.getElementById('loginBtn'),
            signupBtn: document.getElementById('signupBtn'),
            googleLoginBtn: document.getElementById('googleLoginBtn'),
            uploadLocalSessionsBtn: document.getElementById('uploadLocalSessionsBtn'),
            logoutBtn: document.getElementById('logoutBtn'),
            inviteGroup: document.getElementById('inviteGroup'),
            inviteLinkInput: document.getElementById('inviteLinkInput'),
            copyInviteBtn: document.getElementById('copyInviteBtn'),
            storageModeBadge: document.getElementById('storageModeBadge'),
            invitePersonModal: document.getElementById('invitePersonModal'),
            invitePersonModalTitle: document.getElementById('invitePersonModalTitle'),
            invitePersonModalHint: document.getElementById('invitePersonModalHint'),
            invitePersonConfirmBtn: document.getElementById('invitePersonConfirmBtn'),
            invitePersonForm: document.getElementById('invitePersonForm'),
            invitePersonExistingList: document.getElementById('invitePersonExistingList'),
            invitePersonNewNameInput: document.getElementById('invitePersonNewNameInput'),
            invitePersonCancelBtn: document.getElementById('invitePersonCancelBtn'),
            forgotPasswordBtn: document.getElementById('forgotPasswordBtn'),
            accountAvatar: document.getElementById('accountAvatar'),
            authAvatar: document.getElementById('authAvatar'),
            sessionChip: document.getElementById('sessionChip'),
            sessionMenu: document.getElementById('sessionMenu'),
            sessionChipName: document.getElementById('sessionChipName'),
            homeTitle: document.getElementById('homeTitle'),
            statSettlements: document.getElementById('statSettlements'),
            syncBanner: document.getElementById('syncBanner'),
            onboardingCard: document.getElementById('onboardingCard'),
            stepPeople: document.getElementById('stepPeople'),
            stepExpense: document.getElementById('stepExpense'),
            stepSettle: document.getElementById('stepSettle'),
            homeSettleCard: document.getElementById('homeSettleCard'),
            homeSettlePreview: document.getElementById('homeSettlePreview'),
            homeRecentCard: document.getElementById('homeRecentCard'),
            homeRecentList: document.getElementById('homeRecentList'),
            peopleCount: document.getElementById('peopleCount'),
            expenseNoPeopleNotice: document.getElementById('expenseNoPeopleNotice'),
            expenseFormTitle: document.getElementById('expenseFormTitle'),
            splitPreview: document.getElementById('splitPreview'),
            expenseSearchWrap: document.getElementById('expenseSearchWrap'),
            expenseSearchInput: document.getElementById('expenseSearchInput'),
            balancesSettleBtn: document.getElementById('balancesSettleBtn'),
            shareSettlementsBtn: document.getElementById('shareSettlementsBtn'),
            shareInviteBtn: document.getElementById('shareInviteBtn'),
            leaveSessionBtn: document.getElementById('leaveSessionBtn'),
            viewBanner: document.getElementById('viewBanner'),
            viewBannerTitle: document.getElementById('viewBannerTitle'),
            viewBannerText: document.getElementById('viewBannerText'),
            viewShareSection: document.getElementById('viewShareSection'),
            viewShareHint: document.getElementById('viewShareHint'),
            createViewShareBtn: document.getElementById('createViewShareBtn'),
            viewShareLinkGroup: document.getElementById('viewShareLinkGroup'),
            viewShareLinkInput: document.getElementById('viewShareLinkInput'),
            copyViewShareBtn: document.getElementById('copyViewShareBtn'),
            shareViewShareBtn: document.getElementById('shareViewShareBtn'),
            revokeViewShareBtn: document.getElementById('revokeViewShareBtn')
        };
    },

    addPerson(name) {
        if (this.guardViewOnly()) return false;
        const normalized = String(name || '').trim();
        if (!normalized) return false;
        const duplicate = this.people.find((person) => person.localeCompare(normalized, undefined, { sensitivity: 'accent' }) === 0);
        if (duplicate) {
            toast(`"${duplicate}" is already in this session.`, { type: 'error' });
            return false;
        }

        this.people.push(normalized);

        if (!this.collectorPerson) {
            this.collectorPerson = normalized;
        }

        this.render();
        return true;
    },

    removePerson(name) {
        if (this.guardViewOnly()) return false;
        const paidCount = this.expenses.filter((expense) => expense.payer === name).length;
        const sharedCount = this.expenses.filter((expense) => expense.payer !== name && expense.for.includes(name)).length;
        const conversionCount = this.conversions.filter((conversion) => conversion.person === name).length;
        const impacts = [];
        if (paidCount > 0) impacts.push(`${paidCount} expense${paidCount === 1 ? '' : 's'} they paid will be deleted`);
        if (sharedCount > 0) impacts.push(`they will be removed from ${sharedCount} other expense split${sharedCount === 1 ? '' : 's'}`);
        if (conversionCount > 0) impacts.push(`${conversionCount} conversion${conversionCount === 1 ? '' : 's'} will be deleted`);
        const impactText = impacts.length > 0 ? `\n\n- ${impacts.join('\n- ')}` : '';
        if (!confirm(`Remove "${name}"?${impactText}`)) return;

        this.people = this.people.filter((person) => person !== name);

        // Clean up expenses referencing removed person.
        this.expenses = this.expenses
            .map((expense) => ({
                ...expense,
                for: expense.for.filter((beneficiary) => beneficiary !== name)
            }))
            .filter((expense) => expense.payer !== name && expense.for.length > 0);

        this.conversions = this.conversions.filter((conversion) => conversion.person !== name);
        this.pruneMissingConversionReferences();

        if (this.collectorPerson === name) {
            this.collectorPerson = this.people[0] || null;
        }

        this.render();
    },

    renamePersonReferences(oldName, newName, { allowMerge = false } = {}) {
        const previous = String(oldName || '').trim();
        const next = String(newName || '').trim();
        if (!previous || !next || previous === next) return false;
        if (!this.people.includes(previous)) return false;

        const targetExists = this.people.includes(next);
        if (targetExists && !allowMerge) return false;

        if (targetExists) {
            this.people = this.people.filter((person) => person !== previous);
        } else {
            this.people = this.people.map((person) => (person === previous ? next : person));
        }
        this.expenses = this.expenses.map((expense) => ({
            ...expense,
            payer: expense.payer === previous ? next : expense.payer,
            for: Array.isArray(expense.for)
                ? Array.from(new Set(expense.for.map((beneficiary) => (beneficiary === previous ? next : beneficiary))))
                : []
        }));
        this.conversions = this.conversions.map((conversion) => ({
            ...conversion,
            person: conversion.person === previous ? next : conversion.person
        }));

        if (this.collectorPerson === previous) {
            this.collectorPerson = next;
        }

        return true;
    },

    renamePerson(name) {
        if (this.guardViewOnly()) return false;
        const current = String(name || '').trim();
        if (!current || !this.people.includes(current)) return;

        const response = prompt('Enter the new name:', current);
        const next = String(response || '').trim();
        if (!next || next === current) return;

        const shouldMerge = this.people.includes(next);
        if (shouldMerge && !confirm(`"${next}" already exists. Merge "${current}" into "${next}"? This cannot be undone.`)) {
            return;
        }

        const renamed = this.renamePersonReferences(current, next, { allowMerge: shouldMerge });
        if (!renamed) return;

        const session = this.getActiveSession();
        if (session?.memberProfiles && typeof session.memberProfiles === 'object') {
            const updatedProfiles = { ...session.memberProfiles };
            Object.keys(updatedProfiles).forEach((uid) => {
                if (updatedProfiles[uid] === current) {
                    updatedProfiles[uid] = next;
                }
            });
            session.memberProfiles = updatedProfiles;
        }

        this.render();
    },

    upsertExpense(payload) {
        if (this.guardViewOnly()) return false;
        if (!payload?.payer || payload.amount <= 0 || payload.for.length === 0) return false;

        const existingIndex = this.editingExpenseId ? this.expenses.findIndex((expense) => expense.id === this.editingExpenseId) : -1;
        if (existingIndex !== -1) {
            this.expenses[existingIndex] = payload;
        } else {
            this.expenses.push(payload);
        }
        this.editingExpenseId = null;

        this.render();
        return existingIndex !== -1 ? 'updated' : 'added';
    },

    deleteExpense(expenseId) {
        if (this.guardViewOnly()) return false;
        const index = this.expenses.findIndex((expense) => expense.id === expenseId);
        if (index === -1) return;
        const expense = this.expenses[index];

        const original = this.getExpenseOriginal(expense);
        const originalLabel = normalizeCurrency(original.currency) === BASE_CURRENCY ? '' : ` (${formatMoney(original.amount, original.currency)})`;
        if (!confirm(`Delete "${expense.description}" paid by ${expense.payer} - ${formatMoney(expense.amount, BASE_CURRENCY)}${originalLabel}?`)) return;

        this.expenses.splice(index, 1);
        if (this.editingExpenseId === expenseId) {
            this.resetExpenseForm();
        }
        this.render();
        toast('Expense deleted');
    },

    getExpenseOriginal(expense) {
        const currency = normalizeCurrency(expense?.original?.currency || BASE_CURRENCY);
        const originalAmount = Number(expense?.original?.amount);
        if (Number.isFinite(originalAmount) && originalAmount > 0) {
            return { currency, amount: originalAmount };
        }
        return { currency: BASE_CURRENCY, amount: Number(expense?.amount) || 0 };
    },

    getConversionById(id) {
        return this.conversions.find((conversion) => conversion.id === id) || null;
    },

    getConversionLotRate(conversion) {
        const toAmount = Number(conversion?.to?.amount);
        const lkrCost = Number(conversion?.lkrCost);
        if (!Number.isFinite(toAmount) || toAmount <= 0) return null;
        if (!Number.isFinite(lkrCost) || lkrCost < 0) return null;
        return lkrCost / toAmount;
    },

    computeConversionUsage({ excludeExpenseId = null, excludeConversionId = null } = {}) {
        const used = {};
        const add = (conversionId, amount) => {
            if (!conversionId) return;
            const parsed = Number(amount);
            if (!Number.isFinite(parsed) || parsed <= 0) return;
            used[conversionId] = (used[conversionId] || 0) + parsed;
        };

        this.expenses.forEach((expense) => {
            if (excludeExpenseId && expense.id === excludeExpenseId) return;
            const sources = expense?.fx?.sources || [];
            sources.forEach((source) => {
                if (source?.kind !== 'conversion') return;
                add(source.conversionId, source.amount);
            });
        });

        this.conversions.forEach((conversion) => {
            if (excludeConversionId && conversion.id === excludeConversionId) return;
            const sources = conversion?.funding?.sources || [];
            sources.forEach((source) => {
                if (source?.kind !== 'conversion') return;
                add(source.conversionId, source.amount);
            });
        });

        return used;
    },

    getAvailableLots(person, currency, { excludeExpenseId = null, excludeConversionId = null } = {}) {
        const normalizedCurrency = normalizeCurrency(currency);
        const used = this.computeConversionUsage({ excludeExpenseId, excludeConversionId });

        return this.conversions
            .filter((conversion) => conversion.person === person && normalizeCurrency(conversion?.to?.currency) === normalizedCurrency)
            .map((conversion) => {
                const toAmount = Number(conversion?.to?.amount) || 0;
                const usedAmount = used[conversion.id] || 0;
                const remaining = Math.max(0, toAmount - usedAmount);
                return { conversion, remaining };
            })
            .filter(({ remaining }) => remaining > EPSILON)
            .sort((a, b) => (a.conversion.createdAt || 0) - (b.conversion.createdAt || 0));
    },

    computeSourcesLkrCost(sources) {
        let total = 0;
        for (const source of sources || []) {
            if (!source) continue;
            if (source.kind === 'manual') {
                const amount = Number(source.amount);
                const rate = Number(source.rateToBase);
                if (!Number.isFinite(amount) || amount <= 0) return null;
                if (!Number.isFinite(rate) || rate <= 0) return null;
                total += amount * rate;
                continue;
            }

            if (source.kind === 'conversion') {
                const amount = Number(source.amount);
                if (!Number.isFinite(amount) || amount <= 0) return null;
                const conversion = this.getConversionById(source.conversionId);
                const rate = this.getConversionLotRate(conversion);
                if (!conversion || rate === null) return null;
                total += amount * rate;
                continue;
            }
        }
        return total;
    },

    pruneMissingConversionReferences() {
        const existing = new Set(this.conversions.map((conversion) => conversion.id));
        const pruneSources = (sources) =>
            (sources || []).filter((source) => source?.kind !== 'conversion' || existing.has(source.conversionId));

        this.expenses = this.expenses.map((expense) => {
            if (!expense?.fx?.sources) return expense;
            const nextSources = pruneSources(expense.fx.sources);
            if (nextSources.length === expense.fx.sources.length) return expense;
            return { ...expense, fx: { ...expense.fx, sources: nextSources } };
        });

        this.conversions = this.conversions.map((conversion) => {
            if (!conversion?.funding?.sources) return conversion;
            const nextSources = pruneSources(conversion.funding.sources);
            if (nextSources.length === conversion.funding.sources.length) return conversion;
            return { ...conversion, funding: { ...conversion.funding, sources: nextSources } };
        });
    },

    calculateBalances() {
        const balances = Object.fromEntries(this.people.map((person) => [person, 0]));

        this.expenses.forEach((expense) => {
            const share = expense.amount / expense.for.length;
            balances[expense.payer] = (balances[expense.payer] || 0) + expense.amount;

            expense.for.forEach((beneficiary) => {
                balances[beneficiary] = (balances[beneficiary] || 0) - share;
            });
        });

        this.balances = balances;
        return balances;
    },

    calculateSettlements() {
        const balances = this.calculateBalances();

        const debtors = [];
        const creditors = [];

        Object.entries(balances).forEach(([person, balance]) => {
            if (balance < -EPSILON) {
                debtors.push({ person, amount: Math.abs(balance) });
            } else if (balance > EPSILON) {
                creditors.push({ person, amount: balance });
            }
        });

        // Match the largest debts with the largest credits first; this tends to
        // produce the fewest transfers.
        debtors.sort((a, b) => b.amount - a.amount || a.person.localeCompare(b.person));
        creditors.sort((a, b) => b.amount - a.amount || a.person.localeCompare(b.person));

        const settlements = [];
        let debtorIndex = 0;
        let creditorIndex = 0;

        while (debtorIndex < debtors.length && creditorIndex < creditors.length) {
            const debtor = debtors[debtorIndex];
            const creditor = creditors[creditorIndex];
            const settleAmount = Math.min(debtor.amount, creditor.amount);

            settlements.push({
                from: debtor.person,
                to: creditor.person,
                amount: settleAmount
            });

            debtor.amount -= settleAmount;
            creditor.amount -= settleAmount;

            if (debtor.amount < EPSILON) debtorIndex += 1;
            if (creditor.amount < EPSILON) creditorIndex += 1;
        }

        return settlements;
    },

    calculateSimpleSettlements(collector) {
        const balances = this.calculateBalances();

        return Object.entries(balances)
            .filter(([person]) => person !== collector)
            .flatMap(([person, balance]) => {
                if (balance < -EPSILON) {
                    return [{ from: person, to: collector, amount: Math.abs(balance) }];
                }
                if (balance > EPSILON) {
                    return [{ from: collector, to: person, amount: balance }];
                }
                return [];
            });
    },

    save() {
        // A view-only link never writes anything, anywhere.
        if (this.viewOnly) return;
        if (this.loadingFromRemote) return;

        if (this.sessionsOwnerUid) {
            // Showing this account's synced sessions (possibly from the on-device copy while
            // still connecting). Keep edits in memory and in that copy; they are written to
            // Firestore once the account's sessions have been delivered, and merged with
            // anything that changed there meanwhile.
            this.persistActiveSessionToMemory();
            this.writeActiveSessionId(this.activeSessionId, 'remote');
            this.writeRemoteCache();
            if (this.remoteReady && this.currentUser?.uid === this.sessionsOwnerUid) {
                this.queueRemoteSave();
            }
            return;
        }

        // Signed in, but this account's sessions haven't arrived yet: what's on screen is
        // this device's local data, which must not be written anywhere.
        if (this.currentUser) return;

        this.persistActiveSessionToMemory();
        this.saveLocalState();
    },

    /** True when the app is working with an account's synced sessions rather than this device's local ones. */
    isRemoteMode() {
        return !!(this.currentUser || this.sessionsOwnerUid);
    },

    /** Showing an account's sessions from the on-device copy while sign-in is still being restored. */
    isAwaitingAccount() {
        return !this.currentUser && !!this.sessionsOwnerUid;
    },

    getActiveSessionStorageKey(scope = this.isRemoteMode() ? 'remote' : 'local') {
        return scope === 'remote' ? STORAGE_KEYS.remoteActiveSessionId : STORAGE_KEYS.localActiveSessionId;
    },

    readActiveSessionId(scope = this.isRemoteMode() ? 'remote' : 'local') {
        const scopedKey = this.getActiveSessionStorageKey(scope);
        const scopedValue = localStorage.getItem(scopedKey);
        if (scopedValue) return scopedValue;

        if (scope === 'local') {
            const legacyValue = localStorage.getItem(STORAGE_KEYS.activeSessionId);
            if (legacyValue) {
                localStorage.setItem(scopedKey, legacyValue);
                return legacyValue;
            }
        }

        return null;
    },

    writeActiveSessionId(value, scope = this.isRemoteMode() ? 'remote' : 'local') {
        const cleanValue = String(value || '');
        const scopedKey = this.getActiveSessionStorageKey(scope);
        localStorage.setItem(scopedKey, cleanValue);
        if (scope === 'local') {
            localStorage.setItem(STORAGE_KEYS.activeSessionId, cleanValue);
        }
    },

    saveLocalState() {
        try {
            localStorage.setItem(
                STORAGE_KEYS.sessions,
                JSON.stringify({
                    version: 1,
                    sessions: this.sessions
                })
            );
            this.writeActiveSessionId(this.activeSessionId, 'local');
        } catch (error) {
            console.error('Failed to save local data:', error);
        }
    },

    loadLocalState() {
        this.sessionsOwnerUid = null;
        this.remoteReady = false;
        try {
            const stored = JSON.parse(localStorage.getItem(STORAGE_KEYS.sessions) || 'null');
            this.sessions = stored && Array.isArray(stored.sessions) ? stored.sessions : [];
            this.activeSessionId = this.readActiveSessionId('local');
        } catch (error) {
            console.error('Failed to load local sessions:', error);
            this.sessions = [];
            this.activeSessionId = null;
        }

        this.ensureDefaultLocalSession();
        this.loadActiveSessionData();
    },

    ensureDefaultLocalSession() {
        if (!Array.isArray(this.sessions)) this.sessions = [];

        if (this.sessions.length === 0) {
            const legacy = this.readLegacyData();
            const now = Date.now();
            const id = generateId('sess');
            this.sessions = [
                {
                    id,
                    name: 'Default',
                    createdAt: now,
                    updatedAt: now,
                    data: legacy
                }
            ];
            this.activeSessionId = id;
            this.saveLocalState();
            return;
        }

        const activeExists = this.sessions.some((session) => session.id === this.activeSessionId);
        if (!this.activeSessionId || !activeExists) {
            this.activeSessionId = this.sessions[0].id;
            this.writeActiveSessionId(this.activeSessionId, 'local');
        }
    },

    /** Keep an on-device copy of the signed-in account's sessions so a reload can show them right away. */
    writeRemoteCache() {
        const uid = this.sessionsOwnerUid;
        if (!uid || !Array.isArray(this.sessions) || this.sessions.length === 0) return;
        try {
            const serialized = JSON.stringify({ version: 1, uid, sessions: this.sessions });
            if (serialized === this.lastRemoteCacheSerialized) return;
            localStorage.setItem(STORAGE_KEYS.remoteCache, serialized);
            this.lastRemoteCacheSerialized = serialized;
        } catch (error) {
            console.warn('Failed to cache synced sessions on this device:', error);
            this.clearRemoteCache();
        }
    },

    clearRemoteCache() {
        this.lastRemoteCacheSerialized = '';
        try {
            localStorage.removeItem(STORAGE_KEYS.remoteCache);
        } catch {
            // ignore
        }
    },

    /**
     * On startup, show the last signed-in account's sessions from the on-device copy instead
     * of this device's local sessions, while Firebase restores the sign-in and reconnects.
     * Returns false (and changes nothing) when there is no usable copy.
     */
    loadRemoteCache() {
        if (typeof firebase === 'undefined' || !FIREBASE_CONFIG) return false;
        let cached = null;
        try {
            cached = JSON.parse(localStorage.getItem(STORAGE_KEYS.remoteCache) || 'null');
        } catch {
            cached = null;
        }
        const uid = typeof cached?.uid === 'string' ? cached.uid : '';
        const sessions = Array.isArray(cached?.sessions)
            ? cached.sessions.filter((session) => session && typeof session === 'object' && typeof session.id === 'string' && session.id)
            : [];
        if (!uid || sessions.length === 0) return false;

        this.sessions = sessions;
        this.sessionsOwnerUid = uid;
        this.remoteReady = false;
        const savedActiveId = this.readActiveSessionId('remote');
        this.activeSessionId = sessions.some((session) => session.id === savedActiveId) ? savedActiveId : sessions[0].id;
        this.loadActiveSessionData();
        return true;
    },

    // --- View-only links: visitor side -------------------------------------------------

    /** The token of a view-only link in the URL (?view=<token>), or ''. */
    getViewShareTokenFromUrl() {
        try {
            const token = new URL(window.location.href).searchParams.get('view') || '';
            return /^[A-Za-z0-9_-]{16,128}$/.test(token) ? token : '';
        } catch {
            return '';
        }
    },

    /**
     * Opened through a view-only link: show only that link's read-only copy of the session.
     * Nothing from this device (local or signed-in sessions) is loaded, and nothing is saved.
     */
    enterViewOnlyMode(token) {
        this.viewOnly = true;
        this.viewShareToken = token;
        this.viewShareStatus = 'loading';
        this.sessionsOwnerUid = null;
        this.remoteReady = false;
        document.body.classList.add('view-only');
        const chip = this.elements.sessionChip;
        if (chip) {
            chip.removeAttribute('aria-haspopup');
            chip.removeAttribute('aria-expanded');
            chip.removeAttribute('aria-controls');
        }
        this.showViewSession(null);
    },

    /** Load the shared copy (or nothing, while loading or when the link is gone) for display. */
    showViewSession(share) {
        const name = String(share?.name || '').trim() || 'Shared session';
        this.sessions = [
            {
                id: VIEW_SESSION_ID,
                name,
                updatedAt: Number(share?.updatedAt) || 0,
                data: share?.data && typeof share.data === 'object' ? share.data : {}
            }
        ];
        this.activeSessionId = VIEW_SESSION_ID;
        this.expandedBalances = this.expandedBalances || {};
        this.loadActiveSessionData();
        try {
            document.title = share ? `${name} · Ganan` : 'Ganan';
        } catch {}
    },

    startViewShareSync() {
        if (!this.db || !this.viewShareToken) return;
        if (this.viewShareUnsubscribe) {
            this.viewShareUnsubscribe();
            this.viewShareUnsubscribe = null;
        }
        const unsubscribe = this.db
            .collection(FIRESTORE_COLLECTIONS.shares)
            .doc(this.viewShareToken)
            .onSnapshot(
                (snapshot) => {
                    this.viewShareRetryCount = 0;
                    if (!snapshot.exists) {
                        // Not in the offline cache yet only means it hasn't been downloaded.
                        if (snapshot.metadata?.fromCache) return;
                        this.viewShareStatus = 'missing';
                        this.showViewSession(null);
                        this.render();
                        return;
                    }
                    this.viewShareStatus = 'ready';
                    this.showViewSession(snapshot.data() || {});
                    this.render();
                },
                (error) => {
                    console.error('Failed to load the shared session:', error);
                    if (this.viewShareUnsubscribe === unsubscribe) this.viewShareUnsubscribe = null;
                    if (this.viewShareStatus !== 'ready') {
                        this.viewShareStatus = 'error';
                        this.renderViewBanner();
                    }
                    const delay = Math.min(60000, 2000 * 2 ** this.viewShareRetryCount);
                    this.viewShareRetryCount += 1;
                    if (this.viewShareRetryTimer) clearTimeout(this.viewShareRetryTimer);
                    this.viewShareRetryTimer = setTimeout(() => {
                        this.viewShareRetryTimer = null;
                        if (!this.viewShareUnsubscribe) this.startViewShareSync();
                    }, delay);
                }
            );
        this.viewShareUnsubscribe = unsubscribe;
    },

    renderViewBanner() {
        const { viewBanner, viewBannerTitle, viewBannerText } = this.elements;
        if (!viewBanner) return;
        viewBanner.hidden = !this.viewOnly;
        if (!this.viewOnly) return;

        const name = this.getActiveSession()?.name || 'Shared session';
        let title = `Viewing "${name}"`;
        let text = "This is a view-only link. You can see everything, but only the session's members can make changes.";
        if (this.viewShareStatus === 'loading') {
            title = 'Loading shared session…';
            text = 'Getting the latest expenses and balances.';
        } else if (this.viewShareStatus === 'missing') {
            title = 'This link is no longer active';
            text = 'The session was deleted or its members turned off view-only access. Ask them for a new link.';
        } else if (this.viewShareStatus === 'error') {
            title = "Couldn't load the shared session";
            text = this.viewShareRetryTimer ? 'Check your connection. Trying again…' : 'Check your connection and reload the page.';
        }
        viewBanner.classList.toggle('is-problem', this.viewShareStatus === 'missing' || this.viewShareStatus === 'error');
        if (viewBannerTitle) viewBannerTitle.textContent = title;
        if (viewBannerText) viewBannerText.textContent = text;
    },

    /** Stop a change in view-only mode. Returns true (after telling the visitor) when blocked. */
    guardViewOnly() {
        if (!this.viewOnly) return false;
        toast('This is a view-only link. Only session members can make changes.');
        return true;
    },

    // --- View-only links: member side ---------------------------------------------------

    canManageViewShare() {
        return (
            !this.viewOnly &&
            !!this.db &&
            !!this.currentUser?.uid &&
            this.remoteReady &&
            this.sessionsOwnerUid === this.currentUser.uid &&
            !!this.getActiveSession()
        );
    },

    getViewShareLink(token) {
        if (!token) return '';
        const url = new URL(window.location.href);
        url.search = '';
        url.hash = '';
        url.searchParams.set('view', token);
        return url.toString();
    },

    /** The read-only copy published for a view-only link: only what the session shows, never ids of members or the session. */
    buildViewSharePayload(session) {
        const name = String(session?.name || 'Session');
        const data = this.sanitizeForFirestore(this.getActiveSessionDataPayload());
        const signature = hashString(stableStringify({ name, data }));
        return { name, data, signature, updatedAt: Date.now() };
    },

    async createViewShare() {
        if (this.viewShareBusy) return;
        if (!this.canManageViewShare()) {
            toast('Sign in and wait for your sessions to sync to create a view-only link.');
            return;
        }
        const session = this.getActiveSession();
        if (session.viewShareId) return;

        this.viewShareBusy = true;
        this.renderSessions();
        const token = generateShareToken();
        try {
            // Publish what's saved, so the copy matches the session.
            await this.flushPendingRemoteSave();
            const payload = this.buildViewSharePayload(session);
            const batch = this.db.batch();
            batch.set(this.db.collection(FIRESTORE_COLLECTIONS.shareKeys).doc(token), { sessionId: session.id });
            batch.set(this.db.collection(FIRESTORE_COLLECTIONS.shares).doc(token), payload);
            batch.set(this.db.collection(FIRESTORE_COLLECTIONS.sessions).doc(session.id), { viewShareId: token }, { merge: true });
            const commit = batch.commit();
            session.viewShareId = token;
            this.viewSharePublished.set(token, payload.signature);
            this.renderSessions();
            await commit;
            toast('View-only link created. Anyone with it can see this session but not change it.', { type: 'success' });
        } catch (error) {
            console.error('Failed to create view-only link:', error);
            if (session.viewShareId === token) session.viewShareId = null;
            this.viewSharePublished.delete(token);
            toast(
                error?.code === 'permission-denied'
                    ? 'Could not create a view-only link: the Firestore security rules need updating (see README).'
                    : 'Could not create a view-only link. Check your connection and try again.',
                { type: 'error' }
            );
        } finally {
            this.viewShareBusy = false;
            this.renderSessions();
        }
    },

    async revokeViewShare() {
        if (this.viewShareBusy) return;
        if (!this.canManageViewShare()) return;
        const session = this.getActiveSession();
        const token = session.viewShareId;
        if (!token) return;
        if (!confirm('Turn off the view-only link? Anyone who has it will no longer be able to see this session.')) return;

        this.viewShareBusy = true;
        this.renderSessions();
        try {
            const batch = this.db.batch();
            batch.delete(this.db.collection(FIRESTORE_COLLECTIONS.shares).doc(token));
            batch.delete(this.db.collection(FIRESTORE_COLLECTIONS.shareKeys).doc(token));
            batch.set(this.db.collection(FIRESTORE_COLLECTIONS.sessions).doc(session.id), { viewShareId: null }, { merge: true });
            const commit = batch.commit();
            session.viewShareId = null;
            this.viewSharePublished.delete(token);
            this.renderSessions();
            await commit;
            toast('View-only link turned off.');
        } catch (error) {
            console.error('Failed to turn off view-only link:', error);
            toast('Could not turn off the view-only link. Check your connection and try again.', { type: 'error' });
        } finally {
            this.viewShareBusy = false;
            this.renderSessions();
        }
    },

    async copyViewShareLink() {
        const link = this.getViewShareLink(this.getActiveSession()?.viewShareId);
        if (!link) return;
        if (await this.copyText(link)) {
            toast('View-only link copied.', { type: 'success' });
            return;
        }
        const input = this.elements.viewShareLinkInput;
        if (input) {
            input.value = link;
            input.focus();
            input.select();
        }
        toast('Copy failed on this browser. Select the link and copy it manually.', { type: 'error' });
    },

    async shareViewShareLink() {
        const link = this.getViewShareLink(this.getActiveSession()?.viewShareId);
        if (!link) return;
        const name = this.getActiveSession()?.name || 'our group';
        try {
            await navigator.share({ title: `${name} on Ganan`, text: `See the expenses and balances for "${name}" on Ganan:`, url: link });
        } catch (error) {
            if (error?.name !== 'AbortError') this.copyViewShareLink();
        }
    },

    /**
     * Keep the active session's view-only copy up to date. Runs shortly after the session
     * changes (here or on another member's device), and once when a member opens it, so a
     * copy left behind by an older version of the app also catches up.
     */
    queueViewSharePublish() {
        if (!this.canManageViewShare() || !this.getActiveSession()?.viewShareId) return;
        if (this.viewSharePublishTimer) clearTimeout(this.viewSharePublishTimer);
        this.viewSharePublishTimer = setTimeout(() => {
            this.viewSharePublishTimer = null;
            this.viewSharePublishChain = this.viewSharePublishChain
                .then(() => this.publishViewShare())
                .catch((error) => console.warn('Failed to update the view-only copy:', error));
        }, 800);
    },

    async publishViewShare() {
        if (!this.canManageViewShare()) return;
        const session = this.getActiveSession();
        const token = session?.viewShareId;
        if (!token) return;
        // Only publish what has been saved to the session, not edits still waiting to be written
        // (their save queues another update).
        if (this.getActiveSessionSignature() !== this.latestSessionPayloadSignature) return;

        const payload = this.buildViewSharePayload(session);
        if (this.viewSharePublished.get(token) === payload.signature) return;

        const ref = this.db.collection(FIRESTORE_COLLECTIONS.shares).doc(token);
        const existing = await ref.get();
        // A missing copy means the link was turned off (the session will update shortly); don't bring it back.
        if (!existing.exists) return;
        if (existing.data()?.signature === payload.signature) {
            this.viewSharePublished.set(token, payload.signature);
            return;
        }
        // Another member may have switched sessions or turned the link off meanwhile.
        if (this.getActiveSession()?.viewShareId !== token) return;
        await ref.set(payload);
        this.viewSharePublished.set(token, payload.signature);
    },

    async initFirebaseAndAuth() {
        if (this.viewOnly) {
            this.initViewOnlyFirebase();
            return;
        }
        if (typeof firebase === 'undefined' || !FIREBASE_CONFIG) {
            this.authReady = true;
            this.updateAuthUI();
            if (this.elements.authStatusText) {
                this.elements.authStatusText.textContent = 'Firebase is not configured. Add window.GANAN_FIREBASE_CONFIG before app.js.';
            }
            return;
        }

        try {
            this.firebaseApp = firebase.initializeApp(FIREBASE_CONFIG);
            this.auth = firebase.auth();
            this.db = firebase.firestore();
        } catch (error) {
            console.error('Firebase initialization failed:', error);
            this.authReady = true;
            if (this.sessionsOwnerUid) {
                // Can't reach the account: fall back to this device's local sessions.
                this.loadLocalState();
                this.render();
            }
            this.updateAuthUI();
            if (this.elements.authStatusText) {
                this.elements.authStatusText.textContent = 'Failed to initialize Firebase. Check config.';
            }
            return;
        }

        // Keep Firestore data and not-yet-sent writes in IndexedDB, so a reload shows the
        // last synced sessions immediately (only changes are downloaded) and edits made
        // offline or just before a reload are not lost. Must run before any other Firestore
        // call; if it isn't available (e.g. private browsing) Firestore keeps working in memory.
        try {
            const persistence = this.db.enablePersistence({ synchronizeTabs: true });
            if (persistence && typeof persistence.catch === 'function') {
                persistence.catch((error) => {
                    console.warn('Firestore offline persistence is unavailable:', error?.code || error);
                });
            }
        } catch (error) {
            console.warn('Firestore offline persistence is unavailable:', error?.code || error);
        }

        // Complete a Google sign-in that fell back to a full-page redirect.
        this.auth.getRedirectResult().catch((error) => {
            if (!error || error.code === 'auth/no-auth-event') return;
            console.error('Redirect sign-in failed:', error);
            toast(friendlyAuthError(error, 'Google sign-in failed'), { type: 'error' });
        });

        this.auth.onAuthStateChanged(async (user) => {
            const wasSignedIn = !!this.currentUser;
            this.currentUser = user || null;
            this.authReady = true;
            this.remoteReady = false;
            this.pendingActiveSessionId = null;
            this.updateAuthUI();

            if (!user) {
                this.stopSessionSync();
                this.clearRemoteCache();
                this.loadLocalState();
                this.render();
                if (wasSignedIn) toast('Logged out. Showing sessions saved on this device.');
                if (this.getInviteSessionId()) {
                    showPage('account', { push: false });
                    if (this.elements.authStatusText) {
                        this.elements.authStatusText.textContent = "You've been invited to a shared session. Log in or create an account to join it.";
                    }
                }
                return;
            }

            if (!wasSignedIn && currentPageId === 'account') {
                showPage('home');
            }

            if (this.sessionsOwnerUid && this.sessionsOwnerUid !== user.uid) {
                // The on-device copy belongs to another account; don't show it while this one loads.
                this.clearRemoteCache();
                this.loadLocalState();
                this.render();
            }

            // Don't wait for this write: it only resolves once the server acknowledges it,
            // which on a slow connection (or offline) would hold up loading the sessions.
            this.ensureUserProfile(user);

            const inviteSessionId = this.getInviteSessionId();
            if (inviteSessionId) {
                await this.joinSessionByInvite(inviteSessionId);
            }

            this.startSessionSync();
        });
    },

    /** View-only link: connect to Firestore without signing in and follow the shared copy. */
    initViewOnlyFirebase() {
        this.authReady = true;
        if (typeof firebase === 'undefined' || !FIREBASE_CONFIG) {
            this.viewShareStatus = 'error';
            this.render();
            return;
        }
        try {
            this.firebaseApp = firebase.initializeApp(FIREBASE_CONFIG);
            this.db = firebase.firestore();
        } catch (error) {
            console.error('Firebase initialization failed:', error);
            this.viewShareStatus = 'error';
            this.render();
            return;
        }
        try {
            const persistence = this.db.enablePersistence({ synchronizeTabs: true });
            if (persistence && typeof persistence.catch === 'function') {
                persistence.catch((error) => {
                    console.warn('Firestore offline persistence is unavailable:', error?.code || error);
                });
            }
        } catch (error) {
            console.warn('Firestore offline persistence is unavailable:', error?.code || error);
        }
        this.startViewShareSync();
    },

    updateAuthUI() {
        const {
            authStatusText,
            authSignedOutView,
            authSignedInView,
            authUserText,
            inviteGroup,
            uploadLocalSessionsBtn
        } = this.elements;

        const isSignedIn = !!this.currentUser;
        if (authSignedOutView) authSignedOutView.hidden = !this.authReady || isSignedIn;
        if (authSignedInView) authSignedInView.hidden = !isSignedIn;
        if (inviteGroup) inviteGroup.hidden = !isSignedIn || !this.activeSessionId;
        if (this.elements.syncBanner) this.elements.syncBanner.hidden = !this.authReady || isSignedIn || !this.auth;
        this.updateStorageModeUI();
        this.updateAvatars();

        if (uploadLocalSessionsBtn) {
            uploadLocalSessionsBtn.hidden = !isSignedIn;
            uploadLocalSessionsBtn.disabled = this.uploadingLocalSessions;
            uploadLocalSessionsBtn.textContent = this.uploadingLocalSessions ? 'Uploading...' : 'Upload Local Sessions';
        }

        if (!this.authReady) {
            if (authStatusText) authStatusText.textContent = 'Loading authentication...';
            return;
        }

        if (!isSignedIn) {
            if (authStatusText) {
                authStatusText.textContent = this.auth
                    ? 'Sign in to sync sessions across devices and share them with your group.'
                    : 'Cloud sync is unavailable right now (could not reach Firebase). Your data is still saved on this device.';
            }
            return;
        }

        if (authStatusText) authStatusText.textContent = 'You are signed in. Your sessions are synced to the cloud.';
        if (authUserText) authUserText.textContent = this.currentUser.email || this.currentUser.displayName || 'Signed in user';
    },

    getCurrentUserLabel() {
        const user = this.currentUser;
        if (!user) return '';
        return String(user.displayName || '').trim() || String(user.email || '').split('@')[0] || 'You';
    },

    updateAvatars() {
        const { accountAvatar, authAvatar } = this.elements;
        const label = this.getCurrentUserLabel();
        const hue = String(avatarHue(this.currentUser?.email || label));

        if (accountAvatar) {
            if (this.currentUser) {
                accountAvatar.className = 'avatar avatar-sm';
                accountAvatar.style.setProperty('--avatar-hue', hue);
                accountAvatar.textContent = initials(label);
            } else {
                accountAvatar.className = 'avatar avatar-sm avatar-ghost';
                accountAvatar.style.removeProperty('--avatar-hue');
                accountAvatar.innerHTML = '<svg class="icon icon-sm"><use href="#i-user"/></svg>';
            }
        }
        if (authAvatar && this.currentUser) {
            authAvatar.style.setProperty('--avatar-hue', hue);
            authAvatar.textContent = initials(label);
        }
    },

    updateStorageModeUI() {
        const badge = this.elements.storageModeBadge;
        if (!badge) return;

        if (this.viewOnly) {
            badge.textContent = 'View only';
            badge.classList.add('mode-badge-remote');
            badge.classList.remove('mode-badge-local');
            badge.title = 'You can see this session but not change it';
            return;
        }

        const isRemote = this.isRemoteMode();
        badge.textContent = isRemote ? (this.remoteReady ? 'Synced' : 'Syncing') : 'Local';
        badge.classList.toggle('mode-badge-remote', isRemote);
        badge.classList.toggle('mode-badge-local', !isRemote);
        badge.title = isRemote ? 'Data is synced to your account' : 'Data is saved on this device only';
    },

    getStoredLocalSessions() {
        try {
            const stored = JSON.parse(localStorage.getItem(STORAGE_KEYS.sessions) || 'null');
            const sessions = stored && Array.isArray(stored.sessions) ? stored.sessions : [];
            return sessions.filter((session) => session && typeof session === 'object');
        } catch {
            return [];
        }
    },

    async uploadLocalSessionsToFirestore() {
        if (!this.db || !this.currentUser?.uid) {
            toast('Sign in first to upload local sessions.', { type: 'error' });
            return;
        }

        const localSessions = this.getStoredLocalSessions();
        if (localSessions.length === 0) {
            toast('No local sessions found on this device.');
            return;
        }

        if (!confirm(`Upload ${localSessions.length} local session(s) to Firebase? Existing synced sessions will stay unchanged.`)) return;

        this.uploadingLocalSessions = true;
        this.updateAuthUI();

        try {
            const existingSnapshot = await this.db
                .collection(FIRESTORE_COLLECTIONS.sessions)
                .where('memberIds', 'array-contains', this.currentUser.uid)
                .get();

            const importedLocalIds = new Set();
            existingSnapshot.forEach((doc) => {
                const localId = doc.data()?.importedFromLocalId;
                if (localId) importedLocalIds.add(String(localId));
            });

            let uploaded = 0;
            let skipped = 0;
            let firstUploadedRemoteId = null;

            for (const localSession of localSessions) {
                const localId = String(localSession.id || '').trim();
                if (!localId) {
                    skipped += 1;
                    continue;
                }
                if (importedLocalIds.has(localId)) {
                    skipped += 1;
                    continue;
                }

                const data = localSession.data && typeof localSession.data === 'object' ? localSession.data : {};
                const safeName = String(localSession.name || '').trim() || `Imported ${uploaded + 1}`;
                const now = Date.now();
                const remoteId = generateId('sess');
                await this.db.collection(FIRESTORE_COLLECTIONS.sessions).doc(remoteId).set(this.sanitizeForFirestore({
                    name: safeName,
                    ownerId: this.currentUser.uid,
                    memberIds: [this.currentUser.uid],
                    memberProfiles: {},
                    importedFromLocalId: localId,
                    importedAt: now,
                    createdAt: Number(localSession.createdAt) || now,
                    updatedAt: now,
                    data: {
                        people: Array.isArray(data.people) ? data.people : [],
                        expenses: Array.isArray(data.expenses) ? data.expenses : [],
                        conversions: Array.isArray(data.conversions) ? data.conversions : [],
                        smartSettlement: typeof data.smartSettlement === 'boolean' ? data.smartSettlement : true,
                        collectorPerson: data.collectorPerson || null
                    }
                }));
                if (!firstUploadedRemoteId) {
                    firstUploadedRemoteId = remoteId;
                }
                uploaded += 1;
            }

            if (firstUploadedRemoteId) {
                this.switchToSessionWhenAvailable(firstUploadedRemoteId);
            }

            toast(
                uploaded > 0
                    ? `Uploaded ${uploaded} session${uploaded === 1 ? '' : 's'}${skipped ? ` (${skipped} already uploaded)` : ''}.`
                    : 'All local sessions were already uploaded.',
                { type: 'success' }
            );
        } catch (error) {
            console.error('Failed to upload local sessions:', error);
            toast('Failed to upload local sessions.', { type: 'error' });
        } finally {
            this.uploadingLocalSessions = false;
            this.updateAuthUI();
        }
    },

    async ensureUserProfile(user) {
        if (!this.db || !user?.uid) return;
        try {
            await this.db.collection(FIRESTORE_COLLECTIONS.users).doc(user.uid).set(
                {
                    uid: user.uid,
                    email: user.email || null,
                    displayName: user.displayName || null,
                    updatedAt: Date.now()
                },
                { merge: true }
            );
        } catch (error) {
            console.error('Failed to upsert user profile:', error);
        }
    },

    stopSessionSync() {
        if (this.sessionsUnsubscribe) {
            this.sessionsUnsubscribe();
            this.sessionsUnsubscribe = null;
        }
        if (this.sessionSyncRetryTimer) {
            clearTimeout(this.sessionSyncRetryTimer);
            this.sessionSyncRetryTimer = null;
        }
        this.sessionSyncRetryCount = 0;
        if (this.pendingSaveTimer) {
            clearTimeout(this.pendingSaveTimer);
            this.pendingSaveTimer = null;
        }
    },

    startSessionSync() {
        if (!this.db || !this.currentUser?.uid) return;
        const uid = this.currentUser.uid;

        // Replace any existing listener, but keep a pending save: it still has to be written.
        if (this.sessionsUnsubscribe) {
            this.sessionsUnsubscribe();
            this.sessionsUnsubscribe = null;
        }
        if (this.sessionSyncRetryTimer) {
            clearTimeout(this.sessionSyncRetryTimer);
            this.sessionSyncRetryTimer = null;
        }

        const unsubscribe = this.db
            .collection(FIRESTORE_COLLECTIONS.sessions)
            .where('memberIds', 'array-contains', uid)
            .onSnapshot(
                async (snapshot) => {
                    if (this.currentUser?.uid !== uid) return;
                    this.sessionSyncRetryCount = 0;

                    const nextSessions = snapshot.docs
                        .map((doc) => ({ id: doc.id, ...doc.data() }))
                        .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));

                    if (nextSessions.length === 0) {
                        // An empty result from the offline cache only means nothing is cached
                        // yet; wait for the server before deciding the account has no sessions.
                        if (snapshot.metadata?.fromCache) return;
                        try {
                            await this.createDefaultRemoteSession();
                        } catch (error) {
                            console.error('Failed to create default session:', error);
                            toast('Could not create your first synced session.', { type: 'error' });
                        }
                        return;
                    }

                    this.applyRemoteSessions(nextSessions);
                },
                (error) => {
                    console.error('Failed to sync sessions:', error);
                    // The listener stops after an error; start a new one after a short wait so
                    // the app doesn't stay stuck on "Syncing".
                    if (this.sessionsUnsubscribe === unsubscribe) this.sessionsUnsubscribe = null;
                    if (this.currentUser?.uid !== uid) return;
                    if (this.sessionSyncRetryCount === 0) {
                        toast('Failed to sync sessions. Retrying…', { type: 'error' });
                    }
                    const delay = Math.min(60000, 2000 * 2 ** this.sessionSyncRetryCount);
                    this.sessionSyncRetryCount += 1;
                    if (this.sessionSyncRetryTimer) clearTimeout(this.sessionSyncRetryTimer);
                    this.sessionSyncRetryTimer = setTimeout(() => {
                        this.sessionSyncRetryTimer = null;
                        if (this.currentUser?.uid === uid && !this.sessionsUnsubscribe) {
                            this.startSessionSync();
                        }
                    }, delay);
                }
            );
        this.sessionsUnsubscribe = unsubscribe;
    },

    applyRemoteSessions(nextSessions) {
        const uid = this.currentUser?.uid || null;
        const wasReady = this.remoteReady;
        // True when what's on screen already is this account's data (an earlier snapshot, or
        // the on-device copy shown at startup), so local edits to it can be kept.
        const sameAccount = !!uid && this.sessionsOwnerUid === uid;
        const previousActive = this.getActiveSession();

        this.sessions = nextSessions;
        this.sessionsOwnerUid = uid;

        const exists = (candidate) => !!candidate && this.sessions.some((session) => session.id === candidate);
        const inviteSessionId = this.getInviteSessionId();
        const savedActiveId = this.readActiveSessionId('remote');

        let nextActiveId;
        if (exists(this.pendingActiveSessionId)) {
            nextActiveId = this.pendingActiveSessionId;
            this.pendingActiveSessionId = null;
        } else if (this.remoteReady && exists(this.activeSessionId)) {
            nextActiveId = this.activeSessionId;
        } else if (exists(inviteSessionId)) {
            nextActiveId = inviteSessionId;
        } else if (exists(savedActiveId)) {
            nextActiveId = savedActiveId;
        } else if (exists(this.activeSessionId)) {
            nextActiveId = this.activeSessionId;
        } else {
            nextActiveId = this.sessions[0].id;
        }

        const sessionChanged = nextActiveId !== this.loadedSessionId || (!wasReady && !sameAccount);
        if (sessionChanged && wasReady && sameAccount) {
            // Moving away from the session on screen: send its unsaved edits first.
            this.flushPendingRemoteSave();
        }
        this.activeSessionId = nextActiveId;
        this.remoteReady = true;
        this.writeActiveSessionId(this.activeSessionId, 'remote');

        if (sessionChanged) {
            this.loadActiveSessionData();
        } else {
            this.reconcileActiveSessionWithRemote(previousActive);
        }

        this.writeRemoteCache();
        this.render();
        this.queueViewSharePublish();
    },

    /**
     * The active session was updated in Firestore (by us or a collaborator). Bring the
     * local copy up to date without losing local edits that haven't been written yet.
     */
    reconcileActiveSessionWithRemote(previousActive) {
        const session = this.getActiveSession();
        if (!session) return;

        const remote = this.normalizeSessionData(session.data || {});
        const remoteSignature = this.getSessionDataSignature(session.id, remote);
        const localSignature = this.getActiveSessionSignature();
        const hasUnsavedLocalEdits = localSignature !== this.latestSessionPayloadSignature;

        if (hasUnsavedLocalEdits && previousActive?.id === session.id && this.syncBase?.sessionId === session.id) {
            // Member links can be edited locally too (renaming a linked person); keep those edits.
            session.memberProfiles = this.mergeMemberProfiles(this.syncBase.memberProfiles, previousActive.memberProfiles, session.memberProfiles);
        }

        if (remoteSignature === localSignature) {
            // Already in sync (typically the echo of our own save).
            this.markSessionSynced(remoteSignature, remote, session.memberProfiles);
            return;
        }

        if (!hasUnsavedLocalEdits) {
            // A collaborator changed something: reload data but keep any in-progress form input.
            this.loadActiveSessionData({ preserveDraft: true });
            return;
        }

        if (remoteSignature === this.latestSessionPayloadSignature) {
            // Nothing new on the server; keep the local edits, they'll be saved shortly.
            this.persistActiveSessionToMemory();
            return;
        }

        // Both sides changed. Merge item by item so neither the local edit nor the
        // collaborator's change is lost; the merged result is then saved. (Items are matched
        // by id, so very old data without ids keeps the local copy instead.)
        const hasIds = (items) => (Array.isArray(items) ? items : []).every((item) => item && item.id);
        const canMerge = hasIds(session.data?.expenses) && hasIds(session.data?.conversions);
        const base = canMerge && this.syncBase?.sessionId === session.id ? this.syncBase.data : null;
        const merged = this.normalizeSessionData(this.mergeSessionData(base, this.getActiveSessionDataPayload(), remote));
        this.people = merged.people;
        this.expenses = merged.expenses;
        this.conversions = merged.conversions;
        this.smartSettlement = merged.smartSettlement;
        this.collectorPerson = merged.collectorPerson;
        // What the server has now is the base for the next merge.
        this.markSessionSynced(remoteSignature, remote, session.memberProfiles);
        this.persistActiveSessionToMemory();

        if (this.editingExpenseId && !this.expenses.some((expense) => expense.id === this.editingExpenseId)) {
            this.resetExpenseForm();
        }
        this.conversionAllocationsContextKey = null;
        this.fxAllocationsContextKey = null;
        this.syncSettlementControls();
    },

    /**
     * Three-way merge of session data. `base` is what both sides started from; items
     * (expenses, conversions) are matched by id. A local change to an item wins over the
     * remote copy of that item; everything the other side added, changed or removed is kept.
     */
    mergeSessionData(base, local, remote) {
        if (!base) return local;
        const sig = (value) => stableStringify(value === undefined ? null : value);
        const list = (value) => (Array.isArray(value) ? value : []);

        const mergeById = (baseItems, localItems, remoteItems) => {
            const toMap = (items) => new Map(list(items).filter((item) => item?.id).map((item) => [item.id, item]));
            const idsOf = (items) => list(items).filter((item) => item?.id).map((item) => item.id);
            const baseMap = toMap(baseItems);
            const localMap = toMap(localItems);
            const remoteMap = toMap(remoteItems);

            // Which copy of an item to keep, or null to leave it out.
            const pick = (id) => {
                const baseItem = baseMap.get(id);
                const localItem = localMap.get(id);
                if (localItem) {
                    // Added or edited here.
                    if (!baseItem || sig(localItem) !== sig(baseItem)) return localItem;
                    // Untouched here: the server's (possibly updated) copy, unless deleted there.
                    return remoteMap.get(id) || null;
                }
                // Deleted here, or added remotely.
                return baseItem ? null : remoteMap.get(id) || null;
            };

            // Items keep the order of whichever side rearranged them (expenses can be reordered):
            // the local order if it differs from the base, otherwise the server's. Items only the
            // other side has go after them.
            const sameOrder = (a, b) => {
                const inA = new Set(a);
                const inB = new Set(b);
                const sharedA = a.filter((id) => inB.has(id));
                const sharedB = b.filter((id) => inA.has(id));
                return sharedA.length === sharedB.length && sharedA.every((id, index) => id === sharedB[index]);
            };
            const localIds = idsOf(localItems);
            const remoteIds = idsOf(remoteItems);
            const localReordered = !sameOrder(idsOf(baseItems), localIds);
            const ordered = localReordered ? [...localIds, ...remoteIds] : [...remoteIds, ...localIds];

            const merged = [];
            const seen = new Set();
            ordered.forEach((id) => {
                if (seen.has(id)) return;
                seen.add(id);
                const item = pick(id);
                if (item) merged.push(item);
            });
            return merged;
        };

        const expenses = mergeById(base.expenses, local.expenses, remote.expenses);
        const conversions = mergeById(base.conversions, local.conversions, remote.conversions);

        const basePeople = new Set(list(base.people));
        const remotePeople = new Set(list(remote.people));
        const people = list(local.people).filter((person) => !(basePeople.has(person) && !remotePeople.has(person)));
        list(remote.people).forEach((person) => {
            if (!basePeople.has(person) && !people.includes(person)) people.push(person);
        });
        // Never drop someone an expense or conversion still refers to (that would drop the expense).
        const referenced = [];
        expenses.forEach((expense) => referenced.push(expense?.payer, ...list(expense?.for)));
        conversions.forEach((conversion) => referenced.push(conversion?.person));
        referenced.forEach((person) => {
            if (person && !people.includes(person)) people.push(person);
        });

        const pick = (key) => (sig(local[key]) !== sig(base[key]) ? local[key] : remote[key]);

        return {
            people,
            expenses,
            conversions,
            smartSettlement: pick('smartSettlement'),
            collectorPerson: pick('collectorPerson')
        };
    },

    mergeMemberProfiles(base, local, remote) {
        const merged = { ...(remote && typeof remote === 'object' ? remote : {}) };
        const baseProfiles = base && typeof base === 'object' ? base : {};
        Object.entries(local && typeof local === 'object' ? local : {}).forEach(([uid, name]) => {
            if ((name ?? null) !== (baseProfiles[uid] ?? null)) merged[uid] = name;
        });
        return merged;
    },

    /** Record `data` as what Firestore has for the active session. */
    markSessionSynced(signature, data, memberProfiles) {
        this.latestSessionPayloadSignature = signature;
        let snapshot = null;
        try {
            snapshot = JSON.parse(JSON.stringify({ data: data || {}, memberProfiles: memberProfiles || {} }));
        } catch {
            snapshot = null;
        }
        this.syncBase = snapshot ? { sessionId: this.activeSessionId, data: snapshot.data, memberProfiles: snapshot.memberProfiles } : null;
    },

    /**
     * Switch to a session that was just created remotely. The Firestore listener may
     * deliver the new document before or after the write promise resolves, so remember
     * the target and let whichever happens last perform the switch.
     */
    switchToSessionWhenAvailable(sessionId) {
        if (!sessionId) return;
        if (this.sessions.some((session) => session.id === sessionId)) {
            this.pendingActiveSessionId = null;
            this.setActiveSession(sessionId);
            return;
        }
        this.pendingActiveSessionId = sessionId;
    },

    queueRemoteSave() {
        if (!this.db || !this.currentUser?.uid || !this.activeSessionId) return;

        if (this.pendingSaveTimer) {
            clearTimeout(this.pendingSaveTimer);
        }

        this.pendingSaveTimer = setTimeout(() => {
            this.pendingSaveTimer = null;
            this.flushActiveSessionToFirestore().catch((error) => {
                console.error('Failed to save session to Firestore:', error);
            });
        }, 250);
    },

    sanitizeForFirestore(value) {
        if (value === undefined) return undefined;
        if (value === null) return null;
        if (Array.isArray(value)) {
            return value.map((item) => this.sanitizeForFirestore(item));
        }
        if (typeof value === 'object') {
            const output = {};
            Object.entries(value).forEach(([key, entry]) => {
                const sanitized = this.sanitizeForFirestore(entry);
                if (sanitized !== undefined) {
                    output[key] = sanitized;
                }
            });
            return output;
        }
        return value;
    },

    getSessionDataSignature(sessionId, data) {
        return stableStringify({
            activeSessionId: sessionId,
            people: data?.people || [],
            expenses: data?.expenses || [],
            conversions: data?.conversions || [],
            smartSettlement: typeof data?.smartSettlement === 'boolean' ? data.smartSettlement : true,
            collectorPerson: data?.collectorPerson || null
        });
    },

    getActiveSessionSignature() {
        return this.getSessionDataSignature(this.activeSessionId, this.getActiveSessionDataPayload());
    },

    async flushActiveSessionToFirestore() {
        if (!this.db || !this.currentUser?.uid || !this.activeSessionId) return;
        if (!this.remoteReady || this.sessionsOwnerUid !== this.currentUser.uid) return;
        const signature = this.getActiveSessionSignature();
        if (signature === this.latestSessionPayloadSignature) return;

        const session = this.getActiveSession();
        if (!session) return;
        const sessionId = session.id;

        const memberProfiles = session.memberProfiles && typeof session.memberProfiles === 'object' ? session.memberProfiles : {};
        const data = this.sanitizeForFirestore(this.getActiveSessionDataPayload());
        // Only the session data (and member links, which renaming a person updates) is written
        // here. Name, members and owner are changed by their own actions; rewriting them from
        // this device's copy could undo a rename, a join or a removal made elsewhere.
        const payload = this.sanitizeForFirestore({
            ...(session.ownerId ? {} : { ownerId: this.currentUser.uid }),
            memberProfiles,
            updatedAt: Date.now(),
            data
        });

        const previous = this.syncBase?.sessionId === sessionId ? this.syncBase : null;
        // Firestore applies the write locally right away and sends writes in order, so the
        // next edit is compared against this one rather than waiting for the server to answer.
        this.markSessionSynced(signature, data, memberProfiles);

        const write = this.db.collection(FIRESTORE_COLLECTIONS.sessions).doc(sessionId).set(payload, { merge: true });
        this.queueSessionScopedCollectionsSync(sessionId, data, memberProfiles, previous);
        this.queueViewSharePublish();

        try {
            await write;
        } catch (error) {
            toast('Could not save your latest changes. Check your connection and try again.', { type: 'error' });
            throw error;
        }
    },

    /**
     * Mirror the session into the people/expenses collections in the background, one run at
     * a time so runs can't interleave. The first run for a session after the app starts
     * reconciles the mirror with the server; later runs only write what changed.
     */
    queueSessionScopedCollectionsSync(sessionId, data, memberProfiles, previous = null) {
        const task = async () => {
            if (previous && this.mirrorReconciledSessions.has(sessionId)) {
                await this.syncSessionScopedCollections(sessionId, data, memberProfiles, previous);
                return;
            }
            await this.syncSessionScopedCollections(sessionId, data, memberProfiles);
            this.mirrorReconciledSessions.add(sessionId);
        };
        const run = this.mirrorSyncChain.then(task);
        this.mirrorSyncChain = run.catch((error) => {
            console.error('Failed to sync session people/expenses:', error);
        });
        return this.mirrorSyncChain;
    },

    /** Firestore batches are capped at 500 writes; commit in chunks. */
    async commitWriteOps(ops) {
        const CHUNK = 450;
        for (let i = 0; i < ops.length; i += CHUNK) {
            const batch = this.db.batch();
            ops.slice(i, i + CHUNK).forEach((op) => op(batch));
            await batch.commit();
        }
    },

    /**
     * Write the session's people and expenses to their own collections. With `previous`
     * (the data this mirror was last synced to), only the differences are written;
     * without it, the existing documents are read and brought fully in line.
     */
    async syncSessionScopedCollections(sessionId, data, memberProfiles, previous = null) {
        if (!this.db || !sessionId) return;

        const linkedUsers = (profiles) => {
            const map = new Map();
            Object.entries(profiles || {}).forEach(([uid, personName]) => {
                if (!personName) return;
                map.set(String(personName), uid);
            });
            return map;
        };
        const reverseMemberMap = linkedUsers(memberProfiles);
        const personDocId = (personName) => `${sessionId}__${encodeURIComponent(String(personName)).slice(0, 120)}`;
        const personPayload = (personName) => ({
            sessionId,
            name: personName,
            linkedUserId: reverseMemberMap.get(String(personName)) || null,
            updatedAt: Date.now()
        });
        const expensePayload = (expense) =>
            this.sanitizeForFirestore({
                ...expense,
                sessionId,
                updatedAt: Date.now()
            });
        const peopleCollection = this.db.collection(FIRESTORE_COLLECTIONS.people);
        const expenseCollection = this.db.collection(FIRESTORE_COLLECTIONS.expenses);

        if (previous) {
            const previousData = previous.data || {};
            const previousLinks = linkedUsers(previous.memberProfiles);
            const desiredPeopleIds = new Set((data.people || []).map(personDocId));
            const upserts = [];
            const deletes = [];

            const previousPeople = new Set((previousData.people || []).map(String));
            (data.people || []).forEach((personName) => {
                const key = String(personName);
                if (previousPeople.has(key) && (previousLinks.get(key) || null) === (reverseMemberMap.get(key) || null)) return;
                const ref = peopleCollection.doc(personDocId(personName));
                const payload = personPayload(personName);
                upserts.push((batch) => batch.set(ref, payload, { merge: true }));
            });
            previousPeople.forEach((key) => {
                const docId = personDocId(key);
                if (!desiredPeopleIds.has(docId)) deletes.push(peopleCollection.doc(docId));
            });

            const previousExpenses = new Map(
                (previousData.expenses || []).filter((expense) => expense?.id).map((expense) => [expense.id, stableStringify(expense)])
            );
            const desiredExpenseIds = new Set();
            (data.expenses || []).forEach((expense) => {
                if (!expense?.id) return;
                desiredExpenseIds.add(expense.id);
                if (previousExpenses.get(expense.id) === stableStringify(expense)) return;
                const ref = expenseCollection.doc(expense.id);
                const payload = expensePayload(expense);
                upserts.push((batch) => batch.set(ref, payload, { merge: true }));
            });
            previousExpenses.forEach((_, expenseId) => {
                if (!desiredExpenseIds.has(expenseId)) deletes.push(expenseCollection.doc(expenseId));
            });

            // Deletes go one by one: a document that was never mirrored can't be deleted and
            // must not take the other writes down with it.
            await Promise.all([
                this.commitWriteOps(upserts),
                ...deletes.map((ref) =>
                    ref.delete().catch((error) => {
                        console.warn('Failed to delete mirrored document:', ref.id, error?.code || error);
                    })
                )
            ]);
            return;
        }

        const peopleSnapshot = await peopleCollection.where('sessionId', '==', sessionId).get();
        const existingPeople = new Map(peopleSnapshot.docs.map((doc) => [doc.id, doc]));
        const desiredPeopleIds = new Set();
        const peopleOps = [];

        (data.people || []).forEach((personName) => {
            const docId = personDocId(personName);
            desiredPeopleIds.add(docId);
            const payload = personPayload(personName);
            const existing = existingPeople.get(docId)?.data();
            if (existing && existing.sessionId === sessionId && existing.name === payload.name && (existing.linkedUserId ?? null) === payload.linkedUserId) {
                return;
            }
            const ref = peopleCollection.doc(docId);
            peopleOps.push((batch) => batch.set(ref, payload, { merge: true }));
        });

        peopleSnapshot.docs.forEach((doc) => {
            if (!desiredPeopleIds.has(doc.id)) {
                peopleOps.push((batch) => batch.delete(doc.ref));
            }
        });
        await this.commitWriteOps(peopleOps);

        const expenseSnapshot = await expenseCollection.where('sessionId', '==', sessionId).get();
        const existingExpenses = new Map(expenseSnapshot.docs.map((doc) => [doc.id, doc]));
        const desiredExpenseIds = new Set();
        const expenseOps = [];
        const withoutMirrorFields = (value) => {
            const { sessionId: _sessionId, updatedAt: _updatedAt, ...rest } = value || {};
            return rest;
        };

        (data.expenses || []).forEach((expense) => {
            if (!expense?.id) return;
            desiredExpenseIds.add(expense.id);
            const payload = expensePayload(expense);
            const existing = existingExpenses.get(expense.id)?.data();
            if (existing && existing.sessionId === sessionId && stableStringify(withoutMirrorFields(existing)) === stableStringify(withoutMirrorFields(payload))) {
                return;
            }
            const ref = expenseCollection.doc(expense.id);
            expenseOps.push((batch) => batch.set(ref, payload, { merge: true }));
        });

        expenseSnapshot.docs.forEach((doc) => {
            if (!desiredExpenseIds.has(doc.id)) {
                expenseOps.push((batch) => batch.delete(doc.ref));
            }
        });
        await this.commitWriteOps(expenseOps);
    },

    persistActiveSessionToMemory() {
        if (!this.activeSessionId) return;
        const session = this.sessions.find((item) => item.id === this.activeSessionId);
        if (!session) return;

        session.data = {
            people: this.people,
            expenses: this.expenses,
            conversions: this.conversions,
            smartSettlement: this.smartSettlement,
            collectorPerson: this.collectorPerson
        };
        session.updatedAt = Date.now();
    },

    readLegacyData() {
        const safeParse = (key, fallback) => {
            try {
                return JSON.parse(localStorage.getItem(key) || JSON.stringify(fallback));
            } catch {
                return fallback;
            }
        };

        const legacyPeople = safeParse(STORAGE_KEYS.legacyPeople, []);
        const legacyExpenses = safeParse(STORAGE_KEYS.legacyExpenses, []);
        const legacyConversions = safeParse(STORAGE_KEYS.legacyConversions, []);
        const legacySmartSettlement = safeParse(STORAGE_KEYS.legacySmartSettlement, true);
        const legacyCollectorPerson = localStorage.getItem(STORAGE_KEYS.legacyCollectorPerson) || null;

        return {
            people: Array.isArray(legacyPeople) ? legacyPeople : [],
            expenses: Array.isArray(legacyExpenses) ? legacyExpenses : [],
            conversions: Array.isArray(legacyConversions) ? legacyConversions : [],
            smartSettlement: typeof legacySmartSettlement === 'boolean' ? legacySmartSettlement : true,
            collectorPerson: legacyCollectorPerson || null
        };
    },

    async createDefaultRemoteSession() {
        if (!this.db || !this.currentUser?.uid) return;
        const localSession = this.getActiveSession();
        const localData = localSession?.data || this.readLegacyData();
        const now = Date.now();
        const id = localSession?.id || generateId('sess');

        await this.db
            .collection(FIRESTORE_COLLECTIONS.sessions)
            .doc(id)
            .set(this.sanitizeForFirestore({
                name: localSession?.name || 'Default',
                ownerId: this.currentUser.uid,
                memberIds: [this.currentUser.uid],
                memberProfiles: {},
                createdAt: Number(localSession?.createdAt) || now,
                updatedAt: now,
                data: localData
            }));

        this.writeActiveSessionId(id, 'remote');
    },

    getInviteSessionId() {
        const params = new URLSearchParams(window.location.search);
        const inviteSessionId = params.get('session');
        return inviteSessionId ? String(inviteSessionId).trim() : null;
    },

    clearInviteSessionIdFromUrl() {
        try {
            const url = new URL(window.location.href);
            if (!url.searchParams.has('session')) return;
            url.searchParams.delete('session');
            const nextUrl = `${url.pathname}${url.search}${url.hash}`;
            window.history.replaceState({}, '', nextUrl);
        } catch (error) {
            console.warn('Failed to clear invite session from URL:', error);
        }
    },

    async joinSessionByInvite(sessionId) {
        if (!this.db || !this.currentUser?.uid || !sessionId || this.joiningSessionId === sessionId) return;
        this.joiningSessionId = sessionId;

        try {
            const ref = this.db.collection(FIRESTORE_COLLECTIONS.sessions).doc(sessionId);
            const snapshot = await ref.get();
            if (!snapshot.exists) {
                this.clearInviteSessionIdFromUrl();
                toast('This invite link is invalid or the session no longer exists.', { type: 'error' });
                return;
            }

            const session = snapshot.data() || {};
            const memberIds = Array.isArray(session.memberIds) ? session.memberIds : [];
            const memberProfiles = session.memberProfiles && typeof session.memberProfiles === 'object' ? session.memberProfiles : {};

            if (memberIds.includes(this.currentUser.uid)) {
                this.clearInviteSessionIdFromUrl();
                this.switchToSessionWhenAvailable(sessionId);
                return;
            }

            const sessionData = session.data && typeof session.data === 'object' ? session.data : {};
            const sessionPeople = Array.isArray(sessionData.people) ? sessionData.people.map((name) => String(name).trim()).filter(Boolean) : [];
            const linkedPerson = await this.resolveInviteLinkedPerson(sessionPeople);
            if (!linkedPerson) {
                toast('Joining cancelled.', {
                    action: { label: 'Try again', onClick: () => this.joinSessionByInvite(sessionId) }
                });
                return;
            }

            if (!sessionPeople.includes(linkedPerson)) {
                sessionPeople.push(linkedPerson);
            }

            memberProfiles[this.currentUser.uid] = linkedPerson;

            await ref.set(
                {
                    memberIds: firebase.firestore.FieldValue.arrayUnion(this.currentUser.uid),
                    ...this.sanitizeForFirestore({
                        memberProfiles,
                        updatedAt: Date.now(),
                        data: {
                            ...sessionData,
                            people: sessionPeople
                        }
                    })
                },
                { merge: true }
            );

            this.clearInviteSessionIdFromUrl();
            this.switchToSessionWhenAvailable(sessionId);
            toast(`Joined "${session.name || 'session'}" as ${linkedPerson}.`, { type: 'success' });
        } catch (error) {
            console.error('Failed to join invited session:', error);
            const code = error?.code ? ` (${error.code})` : '';
            toast(`Failed to join the session${code}. ${error?.message || ''}`.trim(), { type: 'error' });
        } finally {
            this.joiningSessionId = null;
        }
    },

    getInviteMemberName(existingPeople) {
        const taken = new Set((Array.isArray(existingPeople) ? existingPeople : []).map((name) => String(name).trim()).filter(Boolean));
        const candidates = [
            String(this.currentUser?.displayName || '').trim(),
            String(this.currentUser?.email || '').split('@')[0].trim(),
            'Member'
        ].filter(Boolean);

        for (const candidate of candidates) {
            if (!taken.has(candidate)) return candidate;
        }

        let index = 2;
        while (taken.has(`Member ${index}`)) {
            index += 1;
        }
        return `Member ${index}`;
    },

    async resolveInviteLinkedPerson(existingPeople) {
        const cleanPeople = Array.isArray(existingPeople) ? existingPeople.map((name) => String(name).trim()).filter(Boolean) : [];
        const fallbackMemberName = this.getInviteMemberName(cleanPeople);
        if (cleanPeople.length === 0) return fallbackMemberName;
        return await this.promptForPersonLink(cleanPeople, fallbackMemberName);
    },

    getActiveSessionDataPayload() {
        return {
            people: this.people,
            expenses: this.expenses,
            conversions: this.conversions,
            smartSettlement: this.smartSettlement,
            collectorPerson: this.collectorPerson
        };
    },

    getSessionMemberDisplayName(uid, session) {
        const profileName = String(session?.memberProfiles?.[uid] || '').trim();
        if (profileName) return profileName;
        if (uid === this.currentUser?.uid) {
            const display = String(this.currentUser?.displayName || '').trim();
            if (display) return display;
            const emailName = String(this.currentUser?.email || '').split('@')[0].trim();
            if (emailName) return emailName;
            return 'You';
        }
        return `Member ${String(uid || '').slice(0, 6)}`;
    },

    async renameSessionMember(uid) {
        if (this.guardViewOnly()) return;
        const memberUid = String(uid || '').trim();
        const session = this.getActiveSession();
        if (!this.db || !this.currentUser?.uid || !session || !memberUid) return;

        const isOwner = session.ownerId === this.currentUser.uid;
        const isSelf = memberUid === this.currentUser.uid;
        if (!isOwner && !isSelf) {
            toast('Only the host can rename other members.', { type: 'error' });
            return;
        }

        const currentProfiles = session.memberProfiles && typeof session.memberProfiles === 'object' ? session.memberProfiles : {};
        const updatedProfiles = { ...currentProfiles };
        const linkedName = String(currentProfiles[memberUid] || '').trim();
        const isLinked = Boolean(linkedName) && this.people.includes(linkedName);
        const linkedToOthers = new Set(
            Object.entries(currentProfiles)
                .filter(([otherUid, name]) => otherUid !== memberUid && name)
                .map(([, name]) => String(name).trim())
        );
        const previousName = this.getSessionMemberDisplayName(memberUid, session);

        // A member who isn't linked to anyone in the People list (e.g. the host of a
        // session they created) should pick which person they are, not spawn a new one.
        if (!isLinked) {
            const candidates = this.people.filter((person) => !linkedToOthers.has(person));
            if (candidates.length > 0) {
                const choice = await this.promptForPersonLink(candidates, previousName, {
                    title: isSelf ? 'Which person are you?' : `Which person is ${previousName}?`,
                    hint: 'Link this member to someone already in the session, or enter a new name.',
                    confirmLabel: 'Save',
                    fallbackQuestion: isSelf ? 'Which person are you?' : `Which person is ${previousName}?`
                });
                if (!choice) return;
                if (linkedToOthers.has(choice)) {
                    toast(`"${choice}" is already linked to another member.`, { type: 'error' });
                    return;
                }
                if (!this.people.includes(choice)) {
                    this.people.push(choice);
                }
                updatedProfiles[memberUid] = choice;
                await this.saveMemberProfiles(session, updatedProfiles);
                toast(`Linked to "${choice}".`);
                return;
            }
        }

        const response = prompt('Enter the new member name:', previousName);
        const nextName = String(response || '').trim();
        if (!nextName || nextName === previousName) return;

        if (linkedToOthers.has(nextName)) {
            toast(`"${nextName}" is already linked to another member.`, { type: 'error' });
            return;
        }

        const shouldMerge = this.people.includes(nextName);
        if (shouldMerge && !confirm(`"${nextName}" already exists. Merge "${previousName}" into "${nextName}"? This cannot be undone.`)) {
            return;
        }

        if (this.people.includes(previousName)) {
            const renamed = this.renamePersonReferences(previousName, nextName, { allowMerge: shouldMerge });
            if (!renamed) {
                toast('Could not rename this member.', { type: 'error' });
                return;
            }
        } else if (!this.people.includes(nextName)) {
            this.people.push(nextName);
        }

        updatedProfiles[memberUid] = nextName;
        await this.saveMemberProfiles(session, updatedProfiles);
        toast(`Renamed member to "${nextName}".`);
    },

    /** Persist member→person links along with the (possibly renamed) session data. */
    async saveMemberProfiles(session, updatedProfiles) {
        session.memberProfiles = updatedProfiles;
        const payloadData = this.sanitizeForFirestore(this.getActiveSessionDataPayload());

        await this.db
            .collection(FIRESTORE_COLLECTIONS.sessions)
            .doc(session.id)
            .set(
                this.sanitizeForFirestore({
                    memberProfiles: updatedProfiles,
                    updatedAt: Date.now(),
                    data: payloadData
                }),
                { merge: true }
            );

        const previous = this.syncBase?.sessionId === session.id ? this.syncBase : null;
        this.markSessionSynced(this.getActiveSessionSignature(), payloadData, updatedProfiles);
        this.queueSessionScopedCollectionsSync(session.id, payloadData, updatedProfiles, previous);
        this.render();
    },

    async removeSessionMember(uid) {
        if (this.guardViewOnly()) return;
        const memberUid = String(uid || '').trim();
        const session = this.getActiveSession();
        if (!this.db || !this.currentUser?.uid || !session || !memberUid) return;

        if (session.ownerId !== this.currentUser.uid) {
            toast('Only the host can remove members.', { type: 'error' });
            return;
        }
        if (memberUid === session.ownerId) {
            toast('The host cannot be removed.', { type: 'error' });
            return;
        }

        const memberName = this.getSessionMemberDisplayName(memberUid, session);
        if (!confirm(`Remove "${memberName}" from this session? Their account access will be removed, but all session data will remain.`)) return;

        const existingIds = Array.isArray(session.memberIds) ? session.memberIds : [];
        const nextMemberIds = existingIds.filter((item) => item !== memberUid);
        const updatedProfiles = {
            ...(session.memberProfiles && typeof session.memberProfiles === 'object' ? session.memberProfiles : {})
        };
        delete updatedProfiles[memberUid];

        session.memberIds = nextMemberIds;
        session.memberProfiles = updatedProfiles;

        await this.db
            .collection(FIRESTORE_COLLECTIONS.sessions)
            .doc(session.id)
            .set(
                {
                    memberIds: nextMemberIds,
                    memberProfiles: updatedProfiles,
                    updatedAt: Date.now()
                },
                { merge: true }
            );

        // Re-sync the people mirror so the removed member is no longer linked.
        this.queueSessionScopedCollectionsSync(session.id, this.sanitizeForFirestore(this.getActiveSessionDataPayload()), updatedProfiles);
        this.render();
        toast(`Removed "${memberName}" from the session.`);
    },

    async promptForPersonLink(
        existingPeople,
        suggestedName = '',
        {
            title = 'Join session as',
            hint = 'Pick yourself from the list, or enter a new name.',
            confirmLabel = 'Join Session',
            fallbackQuestion = 'Join as which person?'
        } = {}
    ) {
        const cleanPeople = Array.isArray(existingPeople) ? existingPeople.filter(Boolean) : [];
        if (cleanPeople.length === 0) return null;

        const modal = this.elements.invitePersonModal;
        const form = this.elements.invitePersonForm;
        const existingList = this.elements.invitePersonExistingList;
        const newNameInput = this.elements.invitePersonNewNameInput;

        if (!modal || !form || !existingList || !newNameInput) {
            const list = cleanPeople.map((name, index) => `${index + 1}. ${name}`).join('\n');
            const response = prompt(`${fallbackQuestion}\n${list}\n\nType a number from the list, or type a new name to create another person:`, '');
            const trimmedFallback = String(response || '').trim();
            if (!trimmedFallback) return null;

            const index = Number(trimmedFallback);
            if (Number.isFinite(index) && index >= 1 && index <= cleanPeople.length) {
                return cleanPeople[index - 1];
            }

            const matchedFallback = cleanPeople.find((name) => name.localeCompare(trimmedFallback, undefined, { sensitivity: 'accent' }) === 0);
            return matchedFallback || trimmedFallback;
        }

        if (this.invitePersonModalResolver) {
            this.closeInvitePersonModal(null);
        }

        existingList.innerHTML = cleanPeople
            .map(
                (name) => `
                    <label class="modal-option">
                        <input type="radio" name="invitePersonExisting" value="${this.escape(name)}">
                        <span>${this.escape(name)}</span>
                    </label>
                `
            )
            .join('');

        if (this.elements.invitePersonModalTitle) this.elements.invitePersonModalTitle.textContent = title;
        if (this.elements.invitePersonModalHint) this.elements.invitePersonModalHint.textContent = hint;
        if (this.elements.invitePersonConfirmBtn) this.elements.invitePersonConfirmBtn.textContent = confirmLabel;

        newNameInput.value = '';
        const cleanSuggested = String(suggestedName || '').trim();
        newNameInput.placeholder = cleanSuggested ? `${cleanSuggested} (suggested)` : 'Enter name';
        this.invitePersonModalPreviousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        modal.hidden = false;
        modal.setAttribute('aria-hidden', 'false');
        newNameInput.focus();

        const rawChoice = await new Promise((resolve) => {
            this.invitePersonModalResolver = resolve;
        });
        const trimmed = String(rawChoice || '').trim();
        if (!trimmed) return null;

        const matchedExisting = cleanPeople.find((name) => name.localeCompare(trimmed, undefined, { sensitivity: 'accent' }) === 0);
        return matchedExisting || trimmed;
    },

    closeInvitePersonModal(defaultChoice = null) {
        const modal = this.elements.invitePersonModal;
        const resolver = this.invitePersonModalResolver;
        this.invitePersonModalResolver = null;

        if (modal) {
            modal.hidden = true;
            modal.setAttribute('aria-hidden', 'true');
        }

        if (this.invitePersonModalPreviousFocus) {
            this.invitePersonModalPreviousFocus.focus();
            this.invitePersonModalPreviousFocus = null;
        }

        if (resolver) {
            resolver(defaultChoice);
        }
    },

    submitInvitePersonModal() {
        const form = this.elements.invitePersonForm;
        const newNameInput = this.elements.invitePersonNewNameInput;
        if (!form || !newNameInput || !this.invitePersonModalResolver) return;

        const typed = String(newNameInput.value || '').trim();
        const selected = form.querySelector('input[name="invitePersonExisting"]:checked');
        if (!typed && !selected) {
            toast('Select an existing person or enter a new name.', { type: 'error' });
            newNameInput.focus();
            return;
        }

        this.closeInvitePersonModal(typed || String(selected.value || '').trim());
    },

    getInviteLinkForActiveSession() {
        if (!this.activeSessionId) return '';
        const url = new URL(window.location.href);
        url.searchParams.delete('session');
        url.searchParams.set('session', this.activeSessionId);
        return url.toString();
    },

    async copyText(text) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {}

        const helper = document.createElement('textarea');
        helper.value = text;
        helper.setAttribute('readonly', '');
        helper.style.position = 'fixed';
        helper.style.opacity = '0';
        document.body.appendChild(helper);
        helper.select();
        let copied = false;
        try {
            copied = document.execCommand('copy');
        } catch {
            copied = false;
        }
        helper.remove();
        return copied;
    },

    async copyInviteLink() {
        const inviteLink = this.getInviteLinkForActiveSession();
        if (!inviteLink) return;

        if (await this.copyText(inviteLink)) {
            toast('Invite link copied.', { type: 'success' });
            return;
        }

        const input = this.elements.inviteLinkInput;
        if (input) {
            input.value = inviteLink;
            input.focus();
            input.select();
        }
        toast('Copy failed on this browser. Select the link and copy it manually.', { type: 'error' });
    },

    async shareInviteLink() {
        const inviteLink = this.getInviteLinkForActiveSession();
        if (!inviteLink) return;
        const name = this.getActiveSession()?.name || 'our group';
        try {
            await navigator.share({ title: `Join ${name} on Ganan`, text: `Join "${name}" on Ganan to split expenses:`, url: inviteLink });
        } catch (error) {
            if (error?.name !== 'AbortError') {
                this.copyInviteLink();
            }
        }
    },

    getSettlementsForDisplay() {
        if (this.smartSettlement) return this.calculateSettlements();
        if (!this.collectorPerson) return [];
        return this.calculateSimpleSettlements(this.collectorPerson);
    },

    buildSettlementSummaryText() {
        const sessionName = this.getActiveSession()?.name || 'Ganan';
        const settlements = this.getSettlementsForDisplay();
        const total = this.expenses.reduce((sum, expense) => sum + (Number(expense.amount) || 0), 0);
        const lines = [`${sessionName} - settle up`, `Total spent: ${currencyFormatter.format(total)}`, ''];
        if (settlements.length === 0) {
            lines.push('Everyone is settled up.');
        } else {
            settlements.forEach((item) => {
                lines.push(`- ${item.from} pays ${item.to}: ${currencyFormatter.format(item.amount)}`);
            });
        }
        return lines.join('\n');
    },

    async shareSettlements() {
        const text = this.buildSettlementSummaryText();
        if (typeof navigator.share === 'function') {
            try {
                await navigator.share({ title: 'Settle up', text });
                return;
            } catch (error) {
                if (error?.name === 'AbortError') return;
            }
        }
        if (await this.copyText(text)) {
            toast('Settlement summary copied. Paste it in your group chat.', { type: 'success' });
        } else {
            toast('Could not copy the summary on this browser.', { type: 'error' });
        }
    },

    readAuthForm() {
        const email = this.elements.authEmailInput?.value?.trim() || '';
        const password = this.elements.authPasswordInput?.value || '';
        if (!email) {
            toast('Enter your email address.', { type: 'error' });
            this.elements.authEmailInput?.focus();
            return null;
        }
        if (!password) {
            toast('Enter your password.', { type: 'error' });
            this.elements.authPasswordInput?.focus();
            return null;
        }
        return { email, password };
    },

    ensureAuthAvailable() {
        if (this.auth) return true;
        toast('Sign-in is unavailable right now (Firebase failed to load). Check your connection and reload.', { type: 'error' });
        return false;
    },

    async signUpWithEmail() {
        if (!this.ensureAuthAvailable()) return;
        const credentials = this.readAuthForm();
        if (!credentials) return;
        if (credentials.password.length < 6) {
            toast('Password must be at least 6 characters.', { type: 'error' });
            return;
        }
        await this.auth.createUserWithEmailAndPassword(credentials.email, credentials.password);
        if (this.elements.authPasswordInput) this.elements.authPasswordInput.value = '';
        toast('Account created. You are signed in.', { type: 'success' });
    },

    async loginWithEmail() {
        if (!this.ensureAuthAvailable()) return;
        const credentials = this.readAuthForm();
        if (!credentials) return;
        await this.auth.signInWithEmailAndPassword(credentials.email, credentials.password);
        if (this.elements.authPasswordInput) this.elements.authPasswordInput.value = '';
    },

    async sendPasswordReset() {
        if (!this.ensureAuthAvailable()) return;
        const email = this.elements.authEmailInput?.value?.trim() || '';
        if (!email) {
            toast('Enter your email above, then tap "Forgot password?" again.', { type: 'error' });
            this.elements.authEmailInput?.focus();
            return;
        }
        await this.auth.sendPasswordResetEmail(email);
        toast(`If an account exists for ${email}, a reset link is on its way.`, { type: 'success', duration: 5000 });
    },

    async loginWithGoogle() {
        if (!this.ensureAuthAvailable()) return;
        const provider = new firebase.auth.GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });
        try {
            await this.auth.signInWithPopup(provider);
        } catch (error) {
            // Popups are often blocked in installed PWAs and in-app browsers; fall back to a redirect.
            if (error?.code === 'auth/popup-blocked' || error?.code === 'auth/operation-not-supported-in-this-environment') {
                await this.auth.signInWithRedirect(provider);
                return;
            }
            throw error;
        }
    },

    async logout() {
        if (!this.auth) return;
        const pending = this.flushPendingRemoteSave();
        if (pending) {
            // The write is queued locally either way; don't hang the logout if the server
            // is slow or unreachable.
            await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 3000))]);
        }
        this.clearRemoteCache();
        await this.auth.signOut();
    },

    getActiveSession() {
        if (!this.activeSessionId) return null;
        return this.sessions.find((session) => session.id === this.activeSessionId) || null;
    },

    /** A cleaned-up deep copy of stored session data (the same clean-up applied when a session is loaded). */
    normalizeSessionData(data) {
        const clone = (value, fallback) => {
            try {
                return value ? JSON.parse(JSON.stringify(value)) : fallback;
            } catch {
                return fallback;
            }
        };

        const saved = {
            people: this.people,
            expenses: this.expenses,
            conversions: this.conversions,
            smartSettlement: this.smartSettlement,
            collectorPerson: this.collectorPerson
        };

        try {
            this.people = clone(data?.people, []);
            this.expenses = clone(data?.expenses, []);
            this.conversions = clone(data?.conversions, []);
            this.smartSettlement = typeof data?.smartSettlement === 'boolean' ? data.smartSettlement : true;
            this.collectorPerson = data?.collectorPerson || null;

            this.migrateData();

            if (this.people.length > 0 && (!this.collectorPerson || !this.people.includes(this.collectorPerson))) {
                this.collectorPerson = this.people[0];
            }

            return {
                people: this.people,
                expenses: this.expenses,
                conversions: this.conversions,
                smartSettlement: this.smartSettlement,
                collectorPerson: this.collectorPerson
            };
        } finally {
            this.people = saved.people;
            this.expenses = saved.expenses;
            this.conversions = saved.conversions;
            this.smartSettlement = saved.smartSettlement;
            this.collectorPerson = saved.collectorPerson;
        }
    },

    loadActiveSessionData({ preserveDraft = false } = {}) {
        const session = this.getActiveSession();
        const data = session?.data || {};
        const sameSession = this.loadedSessionId === (session?.id || null);
        this.loadedSessionId = session?.id || null;

        const normalized = this.normalizeSessionData(data);
        this.people = normalized.people;
        this.expenses = normalized.expenses;
        this.conversions = normalized.conversions;
        this.smartSettlement = normalized.smartSettlement;
        this.collectorPerson = normalized.collectorPerson;

        // Record what we loaded so the next save only writes when something really changed,
        // and so later remote changes can be merged with local edits.
        this.markSessionSynced(this.getActiveSessionSignature(), this.getActiveSessionDataPayload(), session?.memberProfiles);

        const keepDraft = preserveDraft && sameSession;
        if (!keepDraft || (this.editingExpenseId && !this.expenses.some((expense) => expense.id === this.editingExpenseId))) {
            this.resetExpenseForm();
        }
        this.conversionAllocationsContextKey = null;
        this.fxAllocationsContextKey = null;
        this.syncSettlementControls();
    },

    syncSettlementControls() {
        if (!this.elements?.smartSettlementToggle) return;

        this.elements.smartSettlementToggle.checked = this.smartSettlement;
        this.elements.smartSettlementToggle.disabled = this.viewOnly;
        this.elements.collectorSelect.disabled = this.viewOnly;
        this.elements.collectorGroup.hidden = this.smartSettlement;
        this.elements.modeIndicator.textContent = this.smartSettlement
            ? 'Fewest possible transfers between people'
            : 'One person collects from and pays out to everyone';

        if (!this.smartSettlement && !this.collectorPerson && this.people.length > 0) {
            this.collectorPerson = this.people[0];
        }

        if (this.collectorPerson) {
            this.elements.collectorSelect.value = this.collectorPerson;
        }
    },

    flushPendingRemoteSave() {
        if (!this.pendingSaveTimer) return null;
        clearTimeout(this.pendingSaveTimer);
        this.pendingSaveTimer = null;
        return this.flushActiveSessionToFirestore().catch((error) => {
            console.error('Failed to save session to Firestore:', error);
        });
    },

    setActiveSession(sessionId) {
        const nextId = String(sessionId || '').trim();
        if (!nextId || nextId === this.activeSessionId) return;
        if (!this.sessions.some((session) => session.id === nextId)) return;

        // Make sure edits to the session we're leaving aren't lost.
        this.persistActiveSessionToMemory();
        this.flushPendingRemoteSave();

        this.activeSessionId = nextId;
        this.writeActiveSessionId(this.activeSessionId);
        this.loadActiveSessionData();
        this.render();
        this.queueViewSharePublish();
    },

    async createSession(name) {
        if (this.guardViewOnly()) return;
        if (this.isAwaitingAccount()) {
            toast('Still connecting to your account. Try again in a moment.');
            return;
        }
        const trimmed = String(name || '').trim();
        const sessionName = trimmed || `Session ${this.sessions.length + 1}`;
        const now = Date.now();
        const id = generateId('sess');

        if (!this.db || !this.currentUser?.uid) {
            this.persistActiveSessionToMemory();
            this.sessions.push({
                id,
                name: sessionName,
                createdAt: now,
                updatedAt: now,
                data: {
                    people: [],
                    expenses: [],
                    conversions: [],
                    smartSettlement: true,
                    collectorPerson: null
                }
            });

            this.activeSessionId = id;
            this.writeActiveSessionId(id, 'local');
            this.loadActiveSessionData();
            this.render();
            return;
        }

        this.persistActiveSessionToMemory();
        this.flushPendingRemoteSave();
        this.pendingActiveSessionId = id;

        await this.db
            .collection(FIRESTORE_COLLECTIONS.sessions)
            .doc(id)
            .set(this.sanitizeForFirestore({
                name: sessionName,
                ownerId: this.currentUser.uid,
                memberIds: [this.currentUser.uid],
                memberProfiles: {},
                createdAt: now,
                updatedAt: now,
                data: {
                    people: [],
                    expenses: [],
                    conversions: [],
                    smartSettlement: true,
                    collectorPerson: null
                }
            }));

        this.switchToSessionWhenAvailable(id);
    },

    async renameActiveSession(name) {
        if (this.guardViewOnly()) return;
        const trimmed = String(name || '').trim();
        if (!trimmed) return;
        if (this.isAwaitingAccount()) {
            toast('Still connecting to your account. Try again in a moment.');
            return;
        }
        const session = this.getActiveSession();
        if (!session) return;
        if (!this.db || !this.currentUser?.uid) {
            session.name = trimmed;
            session.updatedAt = Date.now();
            this.render();
            toast(`Renamed to "${trimmed}".`);
            return;
        }
        session.name = trimmed;
        this.renderSessions();
        await this.db.collection(FIRESTORE_COLLECTIONS.sessions).doc(session.id).set({ name: trimmed, updatedAt: Date.now() }, { merge: true });
        this.queueViewSharePublish();
        toast(`Renamed to "${trimmed}".`);
    },

    isActiveSessionOwner() {
        const session = this.getActiveSession();
        if (!session || !this.currentUser) return true;
        return !session.ownerId || session.ownerId === this.currentUser.uid;
    },

    async leaveActiveSession() {
        if (this.guardViewOnly()) return;
        const session = this.getActiveSession();
        if (!this.db || !this.currentUser?.uid || !session) return;
        if (this.isActiveSessionOwner()) {
            toast('The host cannot leave their own session. Delete it instead.', { type: 'error' });
            return;
        }
        if (!confirm(`Leave "${session.name}"? You will lose access until someone invites you again. The session data stays with the other members.`)) return;

        const nextMemberIds = (Array.isArray(session.memberIds) ? session.memberIds : []).filter((uid) => uid !== this.currentUser.uid);
        const updatedProfiles = { ...(session.memberProfiles && typeof session.memberProfiles === 'object' ? session.memberProfiles : {}) };
        delete updatedProfiles[this.currentUser.uid];

        if (this.pendingSaveTimer) {
            clearTimeout(this.pendingSaveTimer);
            this.pendingSaveTimer = null;
        }

        await this.db
            .collection(FIRESTORE_COLLECTIONS.sessions)
            .doc(session.id)
            .set({ memberIds: nextMemberIds, memberProfiles: updatedProfiles, updatedAt: Date.now() }, { merge: true });
        toast(`You left "${session.name}".`);
    },

    async deleteActiveSession() {
        if (this.guardViewOnly()) return;
        if (this.isAwaitingAccount()) {
            toast('Still connecting to your account. Try again in a moment.');
            return;
        }
        if (this.sessions.length <= 1) {
            toast('You must keep at least one session. Create another one first.', { type: 'error' });
            return;
        }

        const session = this.getActiveSession();
        if (!session) return;

        if (!this.isActiveSessionOwner()) {
            toast('Only the host can delete this session.', { type: 'error' });
            return;
        }

        if (!confirm(`Delete session "${session.name}"? This will remove its people, expenses, and conversions for everyone. This cannot be undone.`)) return;

        if (!this.db || !this.currentUser?.uid) {
            const currentIndex = this.sessions.findIndex((item) => item.id === session.id);
            if (currentIndex === -1) return;

            this.sessions.splice(currentIndex, 1);

            const nextSession = this.sessions[currentIndex] || this.sessions[currentIndex - 1] || this.sessions[0] || null;
            this.activeSessionId = nextSession?.id || null;
            this.writeActiveSessionId(this.activeSessionId, 'local');
            this.loadActiveSessionData();
            this.render();
            toast(`Deleted "${session.name}".`);
            return;
        }

        if (this.pendingSaveTimer) {
            clearTimeout(this.pendingSaveTimer);
            this.pendingSaveTimer = null;
        }

        if (session.viewShareId) {
            // Take down the view-only copy too (while still a member, which the rules require).
            try {
                const batch = this.db.batch();
                batch.delete(this.db.collection(FIRESTORE_COLLECTIONS.shares).doc(session.viewShareId));
                batch.delete(this.db.collection(FIRESTORE_COLLECTIONS.shareKeys).doc(session.viewShareId));
                await batch.commit();
            } catch (error) {
                console.warn('Failed to remove the view-only link:', error);
            }
        }

        const peopleSnapshot = await this.db.collection(FIRESTORE_COLLECTIONS.people).where('sessionId', '==', session.id).get();
        await this.commitWriteOps(peopleSnapshot.docs.map((doc) => (batch) => batch.delete(doc.ref)));

        const expenseSnapshot = await this.db.collection(FIRESTORE_COLLECTIONS.expenses).where('sessionId', '==', session.id).get();
        await this.commitWriteOps(expenseSnapshot.docs.map((doc) => (batch) => batch.delete(doc.ref)));

        await this.db.collection(FIRESTORE_COLLECTIONS.sessions).doc(session.id).delete();
        toast(`Deleted "${session.name}".`);
    },

    migrateData() {
        if (!Array.isArray(this.people)) this.people = [];
        if (!Array.isArray(this.expenses)) this.expenses = [];
        if (!Array.isArray(this.conversions)) this.conversions = [];

        const knownPeople = new Set(this.people);

        this.expenses = this.expenses
            .map((expense) => {
                const baseAmount = Number(expense?.amount);
                const payer = String(expense?.payer || '').trim();
                const beneficiaries = Array.isArray(expense?.for) ? expense.for.filter((p) => knownPeople.has(p)) : [];
                const description = String(expense?.description || 'No description');

                const id = expense?.id || generateId('exp');
                const originalCurrency = normalizeCurrency(expense?.original?.currency || BASE_CURRENCY);
                const originalAmount = Number(expense?.original?.amount);

                const original =
                    Number.isFinite(originalAmount) && originalAmount > 0
                        ? { amount: originalAmount, currency: originalCurrency }
                        : { amount: Number.isFinite(baseAmount) ? baseAmount : 0, currency: BASE_CURRENCY };

                const fx = expense?.fx && typeof expense.fx === 'object' ? expense.fx : null;

                const normalizedFx = fx
                    ? {
                          method: fx.method,
                          rateToBase: fx.rateToBase,
                          sources: Array.isArray(fx.sources)
                              ? fx.sources
                                    .filter((source) => source && (source.kind === 'conversion' || source.kind === 'manual'))
                                    .map((source) => ({
                                        kind: source.kind,
                                        conversionId: source.conversionId,
                                        amount: Number(source.amount),
                                        rateToBase: Number(source.rateToBase)
                                    }))
                              : []
                      }
                    : null;

                return {
                    id,
                    payer,
                    amount: Number.isFinite(baseAmount) ? baseAmount : 0,
                    original,
                    fx: normalizedFx || undefined,
                    for: beneficiaries,
                    description,
                    createdAt: Number(expense?.createdAt) || 0
                };
            })
            .filter((expense) => knownPeople.has(expense.payer) && expense.for.length > 0 && expense.amount > 0);

        this.conversions = this.conversions
            .map((conversion) => {
                const id = conversion?.id || generateId('fx');
                const person = String(conversion?.person || '').trim();
                const fromCurrency = normalizeCurrency(conversion?.from?.currency || BASE_CURRENCY);
                const toCurrency = normalizeCurrency(conversion?.to?.currency || BASE_CURRENCY);
                const fromAmount = Number(conversion?.from?.amount) || 0;
                const toAmount = Number(conversion?.to?.amount) || 0;

                const funding = conversion?.funding && typeof conversion.funding === 'object' ? conversion.funding : null;
                const normalizedFunding = funding
                    ? {
                          method: funding.method,
                          rateToBase: Number(funding.rateToBase),
                          sources: Array.isArray(funding.sources)
                              ? funding.sources
                                    .filter((source) => source && (source.kind === 'conversion' || source.kind === 'manual'))
                                    .map((source) => ({
                                        kind: source.kind,
                                        conversionId: source.conversionId,
                                        amount: Number(source.amount),
                                        rateToBase: Number(source.rateToBase)
                                    }))
                              : []
                      }
                    : null;

                let lkrCost = Number(conversion?.lkrCost);
                if (!Number.isFinite(lkrCost) || lkrCost < 0) {
                    if (fromCurrency === BASE_CURRENCY) {
                        lkrCost = fromAmount;
                    } else if (normalizedFunding?.method === 'manual' && Number.isFinite(normalizedFunding.rateToBase) && normalizedFunding.rateToBase > 0) {
                        lkrCost = fromAmount * normalizedFunding.rateToBase;
                    } else if (Array.isArray(normalizedFunding?.sources) && normalizedFunding.sources.length > 0) {
                        const computed = this.computeSourcesLkrCost(normalizedFunding.sources);
                        lkrCost = computed === null ? 0 : computed;
                    } else {
                        lkrCost = 0;
                    }
                }

                return {
                    id,
                    person,
                    from: { amount: fromAmount, currency: fromCurrency },
                    to: { amount: toAmount, currency: toCurrency },
                    note: String(conversion?.note || ''),
                    funding: normalizedFunding || undefined,
                    lkrCost: Number.isFinite(lkrCost) ? lkrCost : 0,
                    createdAt: Number(conversion?.createdAt) || 0
                };
            })
            .filter((conversion) => knownPeople.has(conversion.person) && conversion.from.amount > 0 && conversion.to.amount > 0);
    },

    clearAll() {
        if (this.guardViewOnly()) return;
        const sessionName = this.getActiveSession()?.name || 'current session';
        if (!confirm(`Clear all people, expenses, and conversions in "${sessionName}"? This cannot be undone.`)) return;

        this.people = [];
        this.expenses = [];
        this.conversions = [];
        this.balances = {};
        this.editingExpenseId = null;
        this.collectorPerson = null;

        this.resetExpenseForm();
        this.render();
        toast('Session data cleared.');
    },

    resetExpenseForm() {
        this.elements.expenseForm.reset();
        this.editingExpenseId = null;
        this.fxAllocationsContextKey = null;
        this.elements.expenseCurrencyInput.value = BASE_CURRENCY;
        this.elements.fxRateInput.value = '';
        this.clearAllocations(this.elements.fxAllocationsContainer);
        // New expenses are split between everyone by default.
        this.elements.beneficiariesContainer.querySelectorAll('.beneficiary-checkbox').forEach((checkbox) => {
            checkbox.checked = true;
        });
        const defaultPayer = this.getDefaultPayer();
        if (defaultPayer) this.elements.payerSelect.value = defaultPayer;
        this.refreshExpenseFxUI();
        this.updateSplitPreview();
        this.elements.submitExpenseBtn.textContent = 'Add Expense';
        if (this.elements.expenseFormTitle) this.elements.expenseFormTitle.textContent = 'Add expense';
        this.elements.cancelEditBtn.hidden = true;
    },

    /** The signed-in user's linked person in a shared session, if any. */
    getDefaultPayer() {
        const uid = this.currentUser?.uid;
        if (!uid) return '';
        const linked = String(this.getActiveSession()?.memberProfiles?.[uid] || '').trim();
        return linked && this.people.includes(linked) ? linked : '';
    },

    render() {
        this.updateAuthUI();
        this.renderSessions();
        this.renderPeople();
        this.renderExpenseForm();
        this.renderConversionForm();
        this.renderExpenseList();
        this.renderHoldings();
        this.renderConversionList();
        this.renderBalances();
        this.renderSettlements();
        this.renderHomeStats();
        this.renderViewBanner();
        this.save();
    },

    onPageShown(pageId) {
        if (pageId === 'add-expense' && !this.editingExpenseId && !this.elements.amountInput.value && this.people.length > 0) {
            // Focus the amount on larger screens only; on phones it would pop the keyboard over the form.
            if (window.matchMedia && window.matchMedia('(min-width: 900px)').matches) {
                this.elements.amountInput.focus({ preventScroll: true });
            }
        }
    },

    avatarHtml(name, size = '') {
        return `<span class="avatar${size ? ` avatar-${size}` : ''}" style="--avatar-hue:${avatarHue(name)}" aria-hidden="true">${this.escape(initials(name))}</span>`;
    },

    renderHomeStats() {
        const total = this.expenses.reduce((sum, expense) => sum + (Number(expense.amount) || 0), 0);
        const settlements = this.getSettlementsForDisplay();
        const sessionName = this.getActiveSession()?.name || 'Session';

        this.elements.statPeople.textContent = String(this.people.length);
        this.elements.statExpenses.textContent = String(this.expenses.length);
        this.elements.statTotal.textContent = currencyFormatter.format(total);
        if (this.elements.statSettlements) this.elements.statSettlements.textContent = String(settlements.length);
        if (this.elements.homeTitle) this.elements.homeTitle.textContent = sessionName;
        if (this.elements.sessionChipName) this.elements.sessionChipName.textContent = sessionName;

        const hasPeople = this.people.length >= 2;
        const hasExpenses = this.expenses.length > 0;
        const { onboardingCard, stepPeople, stepExpense, stepSettle } = this.elements;
        if (onboardingCard) {
            onboardingCard.hidden = hasPeople && hasExpenses;
            stepPeople?.classList.toggle('done', hasPeople);
            stepExpense?.classList.toggle('done', hasExpenses);
            stepSettle?.classList.toggle('done', false);
        }

        const { homeSettleCard, homeSettlePreview, homeRecentCard, homeRecentList } = this.elements;
        if (homeSettleCard && homeSettlePreview) {
            homeSettleCard.hidden = !hasExpenses;
            homeSettlePreview.innerHTML =
                settlements.length === 0
                    ? this.allSettledHtml()
                    : `<div class="mini-list">${settlements.slice(0, 3).map((item) => this.settlementItemHtml(item)).join('')}</div>${
                          settlements.length > 3 ? `<p class="hint">+${settlements.length - 3} more</p>` : ''
                      }`;
        }

        if (homeRecentCard && homeRecentList) {
            homeRecentCard.hidden = !hasExpenses;
            const recent = this.getExpensesInDisplayOrder().slice(0, 3);
            homeRecentList.innerHTML = `<div class="mini-list">${recent.map((expense) => this.expenseCardHtml(expense, { actions: false })).join('')}</div>`;
        }
    },

    renderSessions() {
        const select = this.elements.sessionSelect;
        const container = this.elements.sessionSummaryContainer;
        if (!select || !container) return;

        if (this.elements.sessionMetaText) {
            this.elements.sessionMetaText.textContent = this.currentUser
                ? 'Synced: these sessions live in your account. Sessions saved on this device stay separate until you upload them from Account.'
                : 'Saved on this device only. Sign in to sync and share sessions.';
        }

        if (this.isSessionMenuOpen()) this.renderSessionMenu();
        if (this.elements.sessionChip) {
            this.elements.sessionChip.setAttribute(
                'aria-label',
                this.viewOnly ? `Shared session: ${this.getActiveSession()?.name || 'Session'}` : 'Switch session'
            );
        }

        const sessionOptions = this.sessions.map((session) => [String(session.id), String(session.name || 'Session')]);
        this.setSelectOptions(select, sessionOptions.length > 0 ? sessionOptions : [['', 'No sessions']]);
        this.setSelectValue(select, this.activeSessionId || this.sessions[0]?.id || '');

        const active = this.getActiveSession();
        if (!active) {
            container.innerHTML = '<p class="empty-message">No session selected</p>';
            if (this.elements.inviteGroup) this.elements.inviteGroup.hidden = true;
            if (this.elements.memberManagementGroup) this.elements.memberManagementGroup.hidden = true;
            return;
        }

        const isOwner = this.isActiveSessionOwner();
        if (this.elements.deleteSessionBtn) {
            this.elements.deleteSessionBtn.hidden = !isOwner;
            this.elements.deleteSessionBtn.disabled = this.sessions.length <= 1;
            this.elements.deleteSessionBtn.title = this.sessions.length <= 1 ? 'You must keep at least one session' : '';
        }
        if (this.elements.leaveSessionBtn) {
            this.elements.leaveSessionBtn.hidden = isOwner || !this.currentUser;
        }
        if (this.elements.inviteGroup) {
            this.elements.inviteGroup.hidden = !this.currentUser;
        }
        if (this.elements.shareInviteBtn) {
            this.elements.shareInviteBtn.hidden = typeof navigator.share !== 'function';
        }
        if (this.elements.memberManagementGroup) {
            this.elements.memberManagementGroup.hidden = !this.currentUser;
        }
        if (this.elements.inviteLinkInput) {
            this.elements.inviteLinkInput.value = this.getInviteLinkForActiveSession();
        }
        this.renderViewShareControls(active);
        if (this.elements.renameSessionNameInput && document.activeElement !== this.elements.renameSessionNameInput) {
            this.elements.renameSessionNameInput.placeholder = active.name || 'New name';
        }

        const total = this.expenses.reduce((sum, expense) => sum + (Number(expense.amount) || 0), 0);
        const createdLabel = active.createdAt ? new Date(active.createdAt).toLocaleDateString() : '-';
        const updatedLabel = active.updatedAt ? new Date(active.updatedAt).toLocaleString() : '-';
        const memberCount = Array.isArray(active.memberIds) ? active.memberIds.length : 0;
        const stats = [
            ['People', this.people.length],
            ['Expenses', this.expenses.length],
            ['Total', currencyFormatter.format(total)]
        ];
        if (this.currentUser) stats.push(['Members', memberCount]);

        container.innerHTML = `
            <div class="session-stats" aria-label="Session summary">
                ${stats
                    .map(
                        ([label, value]) => `
                    <div class="session-stat">
                        <p class="session-stat-label">${label}</p>
                        <p class="session-stat-value">${this.escape(String(value))}</p>
                    </div>`
                    )
                    .join('')}
            </div>
            <p class="session-dates">Created ${this.escape(createdLabel)} · Updated ${this.escape(updatedLabel)}</p>
        `;

        if (this.currentUser && this.elements.memberListContainer) {
            const memberIds = Array.isArray(active.memberIds) ? active.memberIds : [];

            this.elements.memberListContainer.innerHTML =
                memberIds.length === 0
                    ? '<p class="empty-message">No members found</p>'
                    : `<ul class="list">${memberIds
                          .map((uid) => {
                              const displayName = this.getSessionMemberDisplayName(uid, active);
                              const isMemberOwner = uid === active.ownerId;
                              const isSelf = uid === this.currentUser.uid;
                              const canRename = isOwner || isSelf;
                              const canRemove = isOwner && !isMemberOwner;
                              const tags = [
                                  isMemberOwner ? '<span class="tag tag-primary">Host</span>' : '',
                                  isSelf ? '<span class="tag">You</span>' : ''
                              ].join('');

                              return `
                                <li class="list-item">
                                    ${this.avatarHtml(displayName)}
                                    <div class="list-item-body">
                                        <span class="list-item-title">${this.escape(displayName)}${tags}</span>
                                    </div>
                                    <div class="member-actions">
                                        ${
                                            canRename
                                                ? `<button class="icon-btn" data-action="rename-member" data-uid="${this.escape(uid)}" type="button" aria-label="Rename ${this.escape(displayName)}" title="Rename"><svg class="icon"><use href="#i-edit"/></svg></button>`
                                                : ''
                                        }
                                        ${
                                            canRemove
                                                ? `<button class="icon-btn danger" data-action="remove-member" data-uid="${this.escape(uid)}" type="button" aria-label="Remove ${this.escape(displayName)}" title="Remove"><svg class="icon"><use href="#i-trash"/></svg></button>`
                                                : ''
                                        }
                                    </div>
                                </li>
                              `;
                          })
                          .join('')}</ul>`;
        }
    },

    /** The view-only link part of the invite card (members only). */
    renderViewShareControls(session) {
        const {
            viewShareSection,
            createViewShareBtn,
            viewShareLinkGroup,
            viewShareLinkInput,
            shareViewShareBtn,
            revokeViewShareBtn,
            copyViewShareBtn
        } = this.elements;
        if (!viewShareSection) return;
        const token = session?.viewShareId || '';
        const canManage = this.canManageViewShare();
        viewShareSection.hidden = !this.currentUser || this.viewOnly;

        if (createViewShareBtn) {
            createViewShareBtn.hidden = !!token;
            createViewShareBtn.disabled = this.viewShareBusy || !canManage;
        }
        if (viewShareLinkGroup) viewShareLinkGroup.hidden = !token;
        if (viewShareLinkInput) viewShareLinkInput.value = this.getViewShareLink(token);
        if (copyViewShareBtn) copyViewShareBtn.disabled = !token;
        if (shareViewShareBtn) shareViewShareBtn.hidden = typeof navigator.share !== 'function';
        if (revokeViewShareBtn) revokeViewShareBtn.disabled = this.viewShareBusy || !canManage;
    },

    renderPeople() {
        if (this.elements.peopleCount) this.elements.peopleCount.textContent = String(this.people.length);

        if (this.people.length === 0) {
            this.elements.peopleList.innerHTML = `
                <li class="empty-state">
                    <svg class="icon" aria-hidden="true"><use href="#i-users"/></svg>
                    <strong>No people yet</strong>
                    <span>Add everyone who shares costs in this session.</span>
                </li>`;
            return;
        }

        const balances = this.calculateBalances();
        const paidTotals = {};
        this.expenses.forEach((expense) => {
            paidTotals[expense.payer] = (paidTotals[expense.payer] || 0) + (Number(expense.amount) || 0);
        });

        this.elements.peopleList.innerHTML = this.people
            .map((person) => {
                const balance = balances[person] || 0;
                const paid = paidTotals[person] || 0;
                const status =
                    balance > EPSILON
                        ? `is owed ${currencyFormatter.format(balance)}`
                        : balance < -EPSILON
                        ? `owes ${currencyFormatter.format(Math.abs(balance))}`
                        : 'settled up';
                return `
                    <li class="list-item">
                        ${this.avatarHtml(person)}
                        <div class="list-item-body">
                            <span class="list-item-title">${this.escape(person)}</span>
                            <span class="list-item-sub">Paid ${currencyFormatter.format(paid)} · ${status}</span>
                        </div>
                        ${
                            this.viewOnly
                                ? ''
                                : `<div class="list-item-actions">
                            <button class="icon-btn" data-action="rename-person" data-person="${this.escape(person)}" type="button" aria-label="Rename ${this.escape(person)}" title="Rename"><svg class="icon"><use href="#i-edit"/></svg></button>
                            <button class="icon-btn danger" data-action="remove-person" data-person="${this.escape(person)}" type="button" aria-label="Remove ${this.escape(person)}" title="Remove"><svg class="icon"><use href="#i-trash"/></svg></button>
                        </div>`
                        }
                    </li>
                `;
            })
            .join('');
    },

    /**
     * Replace a select's options only when they actually changed. Rebuilding the options of
     * an open <select> closes its picker on phones, and render() runs on every sync update.
     */
    setSelectOptions(select, options) {
        const key = JSON.stringify(options);
        if (select.dataset.optionsKey === key) return false;
        const previousValue = select.value;
        select.innerHTML = options.map(([value, label]) => `<option value="${this.escape(value)}">${this.escape(label)}</option>`).join('');
        select.dataset.optionsKey = key;
        if (previousValue && options.some(([value]) => value === previousValue)) {
            select.value = previousValue;
        }
        return true;
    },

    setSelectValue(select, value) {
        if (select.value !== value) select.value = value;
    },

    renderExpenseForm() {
        const personOptions = (placeholder) => [['', placeholder], ...this.people.map((person) => [person, person])];

        this.setSelectOptions(this.elements.payerSelect, personOptions('Select person'));
        this.setSelectOptions(this.elements.collectorSelect, personOptions('Select person to collect'));
        this.setSelectOptions(this.elements.conversionPersonSelect, personOptions('Select person'));

        const payer = this.elements.payerSelect.value;
        if (!(payer && this.people.includes(payer)) && !this.editingExpenseId) {
            const defaultPayer = this.getDefaultPayer();
            if (defaultPayer) this.setSelectValue(this.elements.payerSelect, defaultPayer);
        }

        if (this.collectorPerson) {
            this.setSelectValue(this.elements.collectorSelect, this.collectorPerson);
        }

        // Preserve the user's beneficiary selection across re-renders (e.g. a sync
        // update arriving while they fill the form): the chips are only rebuilt when the
        // people change. New people default to selected unless an existing expense is
        // being edited.
        const container = this.elements.beneficiariesContainer;
        const peopleKey = JSON.stringify(this.people);
        if (container.dataset.peopleKey !== peopleKey) {
            const previousChecks = new Map();
            container.querySelectorAll('.beneficiary-checkbox').forEach((checkbox) => {
                previousChecks.set(checkbox.value, checkbox.checked);
            });
            const editing = this.editingExpenseId ? this.expenses.find((expense) => expense.id === this.editingExpenseId) : null;

            container.innerHTML = this.people
                .map((person) => {
                    const checked = previousChecks.has(person) ? previousChecks.get(person) : editing ? editing.for.includes(person) : true;
                    return `
                    <label class="chip">
                        <input type="checkbox" value="${this.escape(person)}" class="beneficiary-checkbox"${checked ? ' checked' : ''}>
                        <span>${this.escape(person)}</span>
                    </label>
                `;
                })
                .join('');
            container.dataset.peopleKey = peopleKey;
        }

        const noPeople = this.people.length === 0;
        if (this.elements.expenseNoPeopleNotice) this.elements.expenseNoPeopleNotice.hidden = !noPeople;

        this.refreshExpenseFxUI();
        this.updateSplitPreview();
    },

    updateSplitPreview() {
        const preview = this.elements.splitPreview;
        if (!preview) return;
        const checked = this.elements.beneficiariesContainer.querySelectorAll('.beneficiary-checkbox:checked').length;
        const currency = normalizeCurrency(this.elements.expenseCurrencyInput.value);
        const amount = Number.parseFloat(this.elements.amountInput.value);

        if (this.people.length === 0) {
            preview.textContent = '';
            return;
        }
        if (checked === 0) {
            preview.textContent = 'Select at least one person.';
            return;
        }
        if (!Number.isFinite(amount) || amount <= 0) {
            preview.textContent = `Split equally between ${checked} ${checked === 1 ? 'person' : 'people'}.`;
            return;
        }
        preview.innerHTML = `<strong>${this.escape(formatMoney(amount / checked, currency))}</strong> each · ${checked} ${
            checked === 1 ? 'person' : 'people'
        }`;
    },

    renderConversionForm() {
        this.refreshConversionFundingUI();
    },

    getEditingExpenseId() {
        if (!this.editingExpenseId) return null;
        return this.expenses.some((expense) => expense.id === this.editingExpenseId) ? this.editingExpenseId : null;
    },

    getAllocationsMapFromSources(sources) {
        const allocations = {};
        (sources || []).forEach((source) => {
            if (!source || source.kind !== 'conversion') return;
            const amount = Number(source.amount);
            if (!Number.isFinite(amount) || amount <= 0) return;
            allocations[source.conversionId] = (allocations[source.conversionId] || 0) + amount;
        });
        return allocations;
    },

    readAllocationSourcesFromContainer(container) {
        const sources = [];
        if (!container) return sources;

        container.querySelectorAll('input[data-conversion-id]').forEach((input) => {
            const conversionId = input.getAttribute('data-conversion-id');
            const amount = Number(input.value);
            if (!conversionId) return;
            if (!Number.isFinite(amount) || amount <= 0) return;
            sources.push({ kind: 'conversion', conversionId, amount });
        });

        return sources;
    },

    renderAllocationsEditor(container, lotsWithRemaining, allocationsMap) {
        if (!container) return;

        if (!lotsWithRemaining || lotsWithRemaining.length === 0) {
            container.innerHTML = '<p class="empty-message">No matching converted funds available</p>';
            return;
        }

        container.innerHTML = lotsWithRemaining
            .map(({ conversion, remaining }) => {
                const usedByDraft = allocationsMap?.[conversion.id] || 0;
                const availableForDraft = remaining;
                const rate = this.getConversionLotRate(conversion);
                const rateLabel = rate === null ? '' : `Rate: ${roundMoney(rate)} LKR/${this.escape(conversion.to.currency)}`;
                const remainingLabel = `Available: ${formatMoney(remaining, conversion.to.currency)}`;

                return `
                    <div class="allocation-item">
                        <div class="allocation-meta">
                            <div class="allocation-title">${this.escape(conversion.person)}  -  ${formatMoney(conversion.to.amount, conversion.to.currency)}</div>
                            <div class="allocation-subtitle">${this.escape(remainingLabel)}  -  Cost: ${formatMoney(conversion.lkrCost, BASE_CURRENCY)}  -  ${this.escape(rateLabel)}</div>
                        </div>
                        <input
                            type="number"
                            class="allocation-input"
                            data-conversion-id="${this.escape(conversion.id)}"
                            placeholder="0.00"
                            step="0.01"
                            min="0"
                            max="${availableForDraft}"
                            value="${usedByDraft > 0 ? usedByDraft : ''}"
                        >
                    </div>
                `;
            })
            .join('');
    },

    autoFillAllocations(container, lotsWithRemaining, targetAmount) {
        if (!container) return;
        const remainingToFill = Number(targetAmount);
        if (!Number.isFinite(remainingToFill) || remainingToFill <= 0) return;

        let left = remainingToFill;
        lotsWithRemaining.forEach(({ conversion, remaining }) => {
            if (left <= EPSILON) return;
            const take = Math.min(left, remaining);
            const escapedId =
                typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(conversion.id) : String(conversion.id).replace(/\"/g, '\\"');
            const input = container.querySelector(`input[data-conversion-id="${escapedId}"]`);
            if (input) {
                input.value = take > 0 ? String(roundMoney(take)) : '';
            }
            left -= take;
        });
    },

    clearAllocations(container) {
        if (!container) return;
        container.querySelectorAll('input[data-conversion-id]').forEach((input) => {
            input.value = '';
        });
    },

    refreshExpenseFxUI() {
        const rawCurrency = String(this.elements.expenseCurrencyInput.value || '').trim().toUpperCase();
        if (rawCurrency) {
            this.elements.expenseCurrencyInput.value = rawCurrency;
        }
        const currency = rawCurrency || BASE_CURRENCY;

        const isBase = currency === BASE_CURRENCY;
        this.elements.fxGroup.hidden = isBase;
        this.elements.fxManualGroup.hidden = true;
        this.elements.fxAllocationsGroup.hidden = true;
        this.elements.fxPreviewGroup.hidden = isBase;

        if (isBase) {
            this.fxAllocationsContextKey = null;
            this.elements.fxRateInput.value = '';
            this.elements.fxRatePreview.textContent = '';
            this.elements.fxBasePreview.textContent = formatMoney(0, BASE_CURRENCY);
            return;
        }

        const method = this.elements.fxMethodSelect.value || 'manual';
        const payer = this.elements.payerSelect.value;
        const originalAmount = Number.parseFloat(this.elements.amountInput.value);
        const editingExpenseId = this.getEditingExpenseId();

        if (method === 'manual') {
            this.elements.fxManualGroup.hidden = false;
            const rate = Number.parseFloat(this.elements.fxRateInput.value);
            if (Number.isFinite(originalAmount) && originalAmount > 0 && Number.isFinite(rate) && rate > 0) {
                const base = roundMoney(originalAmount * rate);
                this.elements.fxBasePreview.textContent = formatMoney(base, BASE_CURRENCY);
                this.elements.fxRatePreview.textContent = `  -  ${roundMoney(rate)} LKR/${currency}`;
            } else {
                this.elements.fxBasePreview.textContent = formatMoney(0, BASE_CURRENCY);
                this.elements.fxRatePreview.textContent = '';
            }
            return;
        }

        this.elements.fxAllocationsGroup.hidden = false;

        const contextKey = `${payer}|${currency}|${editingExpenseId || ''}`;
        const needsRebuild = this.fxAllocationsContextKey !== contextKey;
        this.fxAllocationsContextKey = contextKey;

        let lots = [];
        if (payer) {
            lots = this.getAvailableLots(payer, currency, { excludeExpenseId: editingExpenseId });
        }

        if (needsRebuild) {
            const existingSources = editingExpenseId
                ? this.expenses.find((expense) => expense.id === editingExpenseId)?.fx?.sources
                : null;
            const allocationsMap = this.getAllocationsMapFromSources(existingSources);
            this.renderAllocationsEditor(this.elements.fxAllocationsContainer, lots, allocationsMap);
        }

        const sources = this.readAllocationSourcesFromContainer(this.elements.fxAllocationsContainer);
        const sumOriginal = sources.reduce((sum, source) => sum + Number(source.amount || 0), 0);
        const cost = this.computeSourcesLkrCost(sources);

        if (cost !== null && Number.isFinite(originalAmount) && originalAmount > 0 && Math.abs(sumOriginal - originalAmount) < EPSILON) {
            const base = roundMoney(cost);
            const effectiveRate = base / originalAmount;
            this.elements.fxBasePreview.textContent = formatMoney(base, BASE_CURRENCY);
            this.elements.fxRatePreview.textContent = `  -  ${roundMoney(effectiveRate)} LKR/${currency}`;
        } else {
            this.elements.fxBasePreview.textContent = formatMoney(0, BASE_CURRENCY);
            this.elements.fxRatePreview.textContent = sources.length > 0 ? '  -  Allocations must match the amount' : '';
        }
    },

    refreshConversionFundingUI() {
        const person = this.elements.conversionPersonSelect.value;
        const rawFromCurrency = String(this.elements.conversionFromCurrency.value || '').trim().toUpperCase();
        const rawToCurrency = String(this.elements.conversionToCurrency.value || '').trim().toUpperCase();
        if (rawFromCurrency) {
            this.elements.conversionFromCurrency.value = rawFromCurrency;
        }
        if (rawToCurrency) {
            this.elements.conversionToCurrency.value = rawToCurrency;
        }
        const fromCurrency = rawFromCurrency || BASE_CURRENCY;
        const toCurrency = rawToCurrency || BASE_CURRENCY;

        const fromAmount = Number.parseFloat(this.elements.conversionFromAmount.value);
        const toAmount = Number.parseFloat(this.elements.conversionToAmount.value);

        const needsFunding = fromCurrency !== BASE_CURRENCY;
        this.elements.conversionFundingGroup.hidden = !needsFunding;
        this.elements.conversionManualGroup.hidden = true;
        this.elements.conversionAllocationsGroup.hidden = true;
        this.elements.conversionPreviewGroup.hidden = false;

        if (!needsFunding) {
            const baseCost = Number.isFinite(fromAmount) && fromAmount > 0 ? roundMoney(fromAmount) : 0;
            const effectiveRate = Number.isFinite(toAmount) && toAmount > 0 ? baseCost / toAmount : null;
            this.elements.conversionCostPreview.textContent = formatMoney(baseCost, BASE_CURRENCY);
            this.elements.conversionRatePreview.textContent =
                effectiveRate !== null && Number.isFinite(effectiveRate) ? `  -  ${roundMoney(effectiveRate)} LKR/${toCurrency}` : '';
            this.conversionAllocationsContextKey = null;
            return;
        }

        const method = this.elements.conversionFundingMethodSelect.value || 'allocations';

        if (method === 'manual') {
            this.elements.conversionManualGroup.hidden = false;
            const rate = Number.parseFloat(this.elements.conversionFromRateToLkrInput.value);
            const baseCost =
                Number.isFinite(fromAmount) && fromAmount > 0 && Number.isFinite(rate) && rate > 0 ? roundMoney(fromAmount * rate) : 0;
            const effectiveRate = Number.isFinite(toAmount) && toAmount > 0 ? baseCost / toAmount : null;

            this.elements.conversionCostPreview.textContent = formatMoney(baseCost, BASE_CURRENCY);
            this.elements.conversionRatePreview.textContent =
                effectiveRate !== null && Number.isFinite(effectiveRate) ? `  -  ${roundMoney(effectiveRate)} LKR/${toCurrency}` : '';
            return;
        }

        this.elements.conversionAllocationsGroup.hidden = false;
        const contextKey = `${person}|${fromCurrency}`;
        const needsRebuild = this.conversionAllocationsContextKey !== contextKey;
        this.conversionAllocationsContextKey = contextKey;

        const lots = person ? this.getAvailableLots(person, fromCurrency) : [];
        if (needsRebuild) {
            this.renderAllocationsEditor(this.elements.conversionAllocationsContainer, lots, {});
        }

        const sources = this.readAllocationSourcesFromContainer(this.elements.conversionAllocationsContainer);
        const sumOriginal = sources.reduce((sum, source) => sum + Number(source.amount || 0), 0);
        const cost = this.computeSourcesLkrCost(sources);

        if (cost !== null && Number.isFinite(fromAmount) && fromAmount > 0 && Math.abs(sumOriginal - fromAmount) < EPSILON) {
            const baseCost = roundMoney(cost);
            const effectiveRate = Number.isFinite(toAmount) && toAmount > 0 ? baseCost / toAmount : null;
            this.elements.conversionCostPreview.textContent = formatMoney(baseCost, BASE_CURRENCY);
            this.elements.conversionRatePreview.textContent =
                effectiveRate !== null && Number.isFinite(effectiveRate) ? `  -  ${roundMoney(effectiveRate)} LKR/${toCurrency}` : '';
        } else {
            this.elements.conversionCostPreview.textContent = formatMoney(0, BASE_CURRENCY);
            this.elements.conversionRatePreview.textContent = sources.length > 0 ? '  -  Allocations must match the from amount' : '';
        }
    },

    renderHoldings() {
        const container = this.elements.holdingsContainer;
        if (!container) return;

        if (this.conversions.length === 0) {
            container.innerHTML = '<p class="empty-message">No holdings yet</p>';
            return;
        }

        const used = this.computeConversionUsage();
        const totals = new Map();

        this.conversions.forEach((conversion) => {
            const toAmount = Number(conversion?.to?.amount) || 0;
            const remaining = Math.max(0, toAmount - (used[conversion.id] || 0));
            if (remaining <= EPSILON) return;

            const key = `${conversion.person}__${normalizeCurrency(conversion.to.currency)}`;
            const rate = this.getConversionLotRate(conversion);
            const lkrValue = rate === null ? 0 : remaining * rate;
            const existing = totals.get(key) || {
                person: conversion.person,
                currency: normalizeCurrency(conversion.to.currency),
                remaining: 0,
                lkrValue: 0
            };

            existing.remaining += remaining;
            existing.lkrValue += lkrValue;
            totals.set(key, existing);
        });

        const cards = Array.from(totals.values())
            .filter((row) => row.remaining > EPSILON)
            .sort((a, b) => a.person.localeCompare(b.person) || a.currency.localeCompare(b.currency))
            .map((row) => {
                const effectiveRate = row.remaining > 0 ? row.lkrValue / row.remaining : 0;
                return `
                    <div class="data-card">
                        <div class="data-card-head">
                            <span class="data-card-title">${this.escape(row.person)}</span>
                            <span class="data-card-value">${formatMoney(row.remaining, row.currency)}</span>
                        </div>
                        <dl class="data-grid">
                            <div><dt>Avg. rate</dt><dd>${row.lkrValue > 0 ? `${roundMoney(effectiveRate)} LKR/${this.escape(row.currency)}` : '-'}</dd></div>
                            <div><dt>Value</dt><dd>${formatMoney(roundMoney(row.lkrValue), BASE_CURRENCY)}</dd></div>
                        </dl>
                    </div>
                `;
            })
            .join('');

        container.innerHTML = cards || '<p class="empty-message">No holdings yet</p>';
    },

    renderConversionList() {
        const container = this.elements.conversionListContainer;
        if (!container) return;

        if (this.conversions.length === 0) {
            container.innerHTML = '<p class="empty-message">No conversions yet</p>';
            return;
        }

        const used = this.computeConversionUsage();
        container.innerHTML = this.conversions
            .slice()
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            .map((conversion) => {
                const usedAmount = used[conversion.id] || 0;
                const remaining = Math.max(0, (Number(conversion?.to?.amount) || 0) - usedAmount);
                const rate = this.getConversionLotRate(conversion);
                const toCurrency = normalizeCurrency(conversion?.to?.currency);
                const rateLabel = rate === null ? '-' : `${roundMoney(rate)} LKR/${toCurrency}`;
                const dateLabel = conversion.createdAt ? new Date(conversion.createdAt).toLocaleDateString() : '';
                const note = conversion.note ? ` · ${this.escape(conversion.note)}` : '';
                const inUse = usedAmount > EPSILON;

                return `
                    <div class="data-card">
                        <div class="data-card-head">
                            <span class="data-card-title">${formatMoney(conversion.from.amount, conversion.from.currency)} → ${formatMoney(
                    conversion.to.amount,
                    conversion.to.currency
                )}</span>
                            ${this.viewOnly ? '' : `<button class="icon-btn danger btn-conversion-delete" data-conv-id="${this.escape(conversion.id)}" type="button" aria-label="Delete conversion" title="${
                    inUse ? 'Used by an expense; cannot delete' : 'Delete'
                }"${inUse ? ' disabled' : ''}><svg class="icon"><use href="#i-trash"/></svg></button>`}
                        </div>
                        <p class="text-muted text-small">${this.escape(conversion.person)}${dateLabel ? ` · ${this.escape(dateLabel)}` : ''}${note}</p>
                        <dl class="data-grid">
                            <div><dt>Cost</dt><dd>${formatMoney(roundMoney(conversion.lkrCost), BASE_CURRENCY)}</dd></div>
                            <div><dt>Rate</dt><dd>${this.escape(rateLabel)}</dd></div>
                            <div><dt>Remaining</dt><dd>${formatMoney(remaining, conversion.to.currency)}</dd></div>
                        </dl>
                    </div>
                `;
            })
            .join('');
    },

    /**
     * Expenses in the order they're listed: the reverse of the stored array, so a newly added
     * expense appears at the top. The stored order is what the user arranges by dragging.
     */
    getExpensesInDisplayOrder() {
        return this.expenses.slice().reverse();
    },

    /** Move an expense to a position in the displayed list. Returns true if the order changed. */
    moveExpenseInDisplayOrder(expenseId, toIndex) {
        if (this.guardViewOnly()) return;
        const display = this.getExpensesInDisplayOrder();
        const from = display.findIndex((expense) => expense.id === expenseId);
        if (from === -1) return false;
        const target = Math.max(0, Math.min(display.length - 1, Number(toIndex) || 0));
        if (target === from) return false;
        const [moved] = display.splice(from, 1);
        display.splice(target, 0, moved);
        this.expenses = display.reverse();
        this.render();
        return true;
    },
    /** Drag-to-reorder for the expense list (pointer events, so it works with touch and mouse). */
    initExpenseReorder() {
        const container = this.elements.expenseListContainer;
        if (!container) return;

        container.addEventListener('pointerdown', (event) => {
            const handle = event.target.closest('[data-drag-handle]');
            if (!handle || this.expenseDrag) return;
            if (event.pointerType === 'mouse' && event.button !== 0) return;
            const card = handle.closest('.expense-card');
            const cards = Array.from(container.querySelectorAll('.expense-card'));
            if (!card || cards.length < 2) return;

            event.preventDefault();
            try {
                handle.setPointerCapture(event.pointerId);
            } catch {
                // ignore
            }

            const rects = cards.map((item) => item.getBoundingClientRect());
            const startIndex = cards.indexOf(card);
            const neighbour = rects[startIndex + 1] || rects[startIndex - 1];
            const gap = neighbour
                ? Math.max(0, neighbour.top > rects[startIndex].top ? neighbour.top - rects[startIndex].bottom : rects[startIndex].top - neighbour.bottom)
                : 0;

            const drag = {
                pointerId: event.pointerId,
                handle,
                card,
                cards,
                startIndex,
                targetIndex: startIndex,
                slot: rects[startIndex].height + gap,
                centers: rects.map((rect) => rect.top + window.scrollY + rect.height / 2),
                startPageY: event.clientY + window.scrollY,
                clientY: event.clientY,
                scrollFrame: null
            };
            this.expenseDrag = drag;
            card.classList.add('dragging');
            container.classList.add('is-reordering');

            const update = () => {
                const pageY = drag.clientY + window.scrollY;
                const dy = pageY - drag.startPageY;
                drag.card.style.transform = `translateY(${dy}px)`;
                const draggedCenter = drag.centers[drag.startIndex] + dy;
                let target = 0;
                drag.centers.forEach((center, index) => {
                    if (index !== drag.startIndex && center < draggedCenter) target += 1;
                });
                drag.targetIndex = target;
                drag.cards.forEach((item, index) => {
                    if (index === drag.startIndex) return;
                    let shift = 0;
                    if (drag.startIndex < index && index <= target) shift = -drag.slot;
                    else if (target <= index && index < drag.startIndex) shift = drag.slot;
                    item.style.transform = shift ? `translateY(${shift}px)` : '';
                });
            };

            // Scroll the page while the card is held near the top or bottom edge.
            const autoScroll = () => {
                drag.scrollFrame = null;
                if (this.expenseDrag !== drag) return;
                const topbar = document.querySelector('.topbar')?.getBoundingClientRect();
                const tabbar = document.getElementById('appNav')?.getBoundingClientRect();
                const topEdge = (topbar ? topbar.bottom : 0) + 48;
                const tabbarAtBottom = tabbar && tabbar.top > window.innerHeight / 2;
                const bottomEdge = (tabbarAtBottom ? tabbar.top : window.innerHeight) - 48;
                let step = 0;
                if (drag.clientY < topEdge) step = -Math.min(18, Math.ceil((topEdge - drag.clientY) / 3));
                else if (drag.clientY > bottomEdge) step = Math.min(18, Math.ceil((drag.clientY - bottomEdge) / 3));
                if (step !== 0) {
                    const before = window.scrollY;
                    window.scrollBy(0, step);
                    if (window.scrollY !== before) update();
                }
                drag.scrollFrame = requestAnimationFrame(autoScroll);
            };

            const onMove = (moveEvent) => {
                if (moveEvent.pointerId !== drag.pointerId) return;
                moveEvent.preventDefault();
                drag.clientY = moveEvent.clientY;
                update();
                if (!drag.scrollFrame) drag.scrollFrame = requestAnimationFrame(autoScroll);
            };

            const finish = (commit) => {
                if (this.expenseDrag !== drag) return;
                handle.removeEventListener('pointermove', onMove);
                handle.removeEventListener('pointerup', onUp);
                handle.removeEventListener('pointercancel', onCancel);
                handle.removeEventListener('lostpointercapture', onCancel);
                if (drag.scrollFrame) cancelAnimationFrame(drag.scrollFrame);
                drag.cards.forEach((item) => {
                    item.style.transform = '';
                });
                card.classList.remove('dragging');
                container.classList.remove('is-reordering');
                this.expenseDrag = null;

                const moved = commit && drag.targetIndex !== drag.startIndex && this.moveExpenseInDisplayOrder(card.dataset.expenseId, drag.targetIndex);
                if (!moved && this.expenseListRenderPending) this.renderExpenseList();
                if (moved) this.focusExpenseDragHandle(card.dataset.expenseId);
            };
            const onUp = (upEvent) => {
                if (upEvent.pointerId === drag.pointerId) finish(true);
            };
            const onCancel = () => finish(false);

            handle.addEventListener('pointermove', onMove);
            handle.addEventListener('pointerup', onUp);
            handle.addEventListener('pointercancel', onCancel);
            handle.addEventListener('lostpointercapture', onCancel);
        });

        // Keyboard reordering: focus a handle and press the up/down arrow keys.
        container.addEventListener('keydown', (event) => {
            const handle = event.target.closest('[data-drag-handle]');
            if (!handle || this.expenseDrag) return;
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            const expenseId = handle.closest('.expense-card')?.dataset.expenseId;
            const display = this.getExpensesInDisplayOrder();
            const index = display.findIndex((expense) => expense.id === expenseId);
            if (index === -1) return;
            if (this.moveExpenseInDisplayOrder(expenseId, index + (event.key === 'ArrowUp' ? -1 : 1))) {
                this.focusExpenseDragHandle(expenseId);
            }
        });
    },

    focusExpenseDragHandle(expenseId) {
        const cards = this.elements.expenseListContainer?.querySelectorAll('.expense-card') || [];
        const card = Array.from(cards).find((item) => item.dataset.expenseId === expenseId);
        card?.querySelector('[data-drag-handle]')?.focus({ preventScroll: true });
    },

    /** The top-bar session switcher. */
    renderSessionMenu() {
        const menu = this.elements.sessionMenu;
        if (!menu) return;
        const items = this.sessions.map((session) => [String(session.id), String(session.name || 'Session')]);
        const key = JSON.stringify([items, this.activeSessionId]);
        if (menu.dataset.key === key) return;
        menu.dataset.key = key;
        menu.innerHTML = `
            <p class="session-menu-label" aria-hidden="true">Sessions</p>
            ${items
                .map(([id, name]) => {
                    const active = id === this.activeSessionId;
                    return `<button type="button" class="session-menu-item${active ? ' active' : ''}" role="menuitemradio" aria-checked="${active}" data-session-id="${this.escape(id)}"><span class="session-menu-name">${this.escape(name)}</span>${
                        active ? '<svg class="icon" aria-hidden="true"><use href="#i-check"/></svg>' : ''
                    }</button>`;
                })
                .join('')}
            <div class="session-menu-divider" role="separator"></div>
            <button type="button" class="session-menu-item" role="menuitem" data-session-action="new"><svg class="icon" aria-hidden="true"><use href="#i-plus"/></svg><span>New session</span></button>
            <button type="button" class="session-menu-item" role="menuitem" data-session-action="manage"><svg class="icon" aria-hidden="true"><use href="#i-folder"/></svg><span>Manage sessions</span></button>
        `;
    },

    isSessionMenuOpen() {
        return !!this.elements.sessionMenu && !this.elements.sessionMenu.hidden;
    },

    openSessionMenu() {
        const menu = this.elements.sessionMenu;
        const chip = this.elements.sessionChip;
        if (!menu || !chip) return;
        closeMenu();
        this.renderSessionMenu();
        menu.hidden = false;
        chip.setAttribute('aria-expanded', 'true');

        // Line the menu up under the chip, kept inside the top bar.
        const bar = chip.offsetParent;
        const maxLeft = (bar ? bar.clientWidth : window.innerWidth) - menu.offsetWidth - 12;
        menu.style.left = `${Math.max(12, Math.min(chip.offsetLeft, maxLeft))}px`;

        const current = menu.querySelector('.session-menu-item.active') || menu.querySelector('.session-menu-item');
        current?.focus({ preventScroll: true });
    },

    closeSessionMenu({ focusChip = false } = {}) {
        const menu = this.elements.sessionMenu;
        if (!menu || menu.hidden) return;
        menu.hidden = true;
        this.elements.sessionChip?.setAttribute('aria-expanded', 'false');
        if (focusChip) this.elements.sessionChip?.focus({ preventScroll: true });
    },

    toggleSessionMenu() {
        if (this.isSessionMenuOpen()) {
            this.closeSessionMenu();
        } else {
            this.openSessionMenu();
        }
    },

    /** Switch sessions from the menu (or anywhere), with a confirmation toast. */
    switchSessionFromUi(sessionId) {
        if (!sessionId || sessionId === this.activeSessionId) return;
        this.setActiveSession(sessionId);
        const name = this.getActiveSession()?.name;
        if (name && this.activeSessionId === sessionId) toast(`Switched to "${name}".`);
    },


    expenseCardHtml(expense, { actions = true, sortable = false } = {}) {
        const original = this.getExpenseOriginal(expense);
        const base = Number(expense.amount) || 0;
        const isForeign = normalizeCurrency(original.currency) !== BASE_CURRENCY;
        const count = expense.for.length;
        const perShare = count > 0 ? base / count : 0;
        const everyone = count === this.people.length && count > 1;
        const splitLabel = everyone ? `Everyone (${count})` : expense.for.join(', ');
        const dateLabel = formatRelativeDate(expense.createdAt);
        const fxDetails = actions && Array.isArray(expense?.fx?.sources) && expense.fx.sources.length > 0 ? this.renderFxSourcesDetails(expense) : '';
        let originalLabel = '';
        if (isForeign) {
            let rateLabel = '';
            if (expense?.fx?.method === 'manual' && Number(expense?.fx?.rateToBase) > 0) {
                rateLabel = ` @ ${roundMoney(Number(expense.fx.rateToBase))}`;
            } else if (original.amount > 0) {
                rateLabel = ` @ ${roundMoney(base / original.amount)}`;
            }
            originalLabel = `<span class="expense-original">${formatMoney(original.amount, original.currency)}${this.escape(rateLabel)}</span>`;
        }

        if (this.viewOnly) sortable = false;
        return `
            <article class="expense-card${sortable ? ' is-sortable' : ''}" data-expense-id="${this.escape(expense.id)}">
                ${
                    sortable
                        ? `<button class="drag-handle" type="button" data-drag-handle aria-label="Reorder ${this.escape(expense.description)}. Drag, or use the up and down arrow keys." title="Drag to reorder"><svg class="icon" aria-hidden="true"><use href="#i-grip"/></svg></button>`
                        : ''
                }
                ${this.avatarHtml(expense.payer)}
                <div class="expense-main">
                    <div class="expense-title">${this.escape(expense.description)}</div>
                    <div class="expense-meta">${this.escape(expense.payer)} paid${dateLabel ? ` · ${this.escape(dateLabel)}` : ''}</div>
                </div>
                <div class="expense-amount">${formatMoney(base, BASE_CURRENCY)}${originalLabel}</div>
                ${
                    actions
                        ? `<div class="expense-footer">
                    <span class="expense-split">For ${this.escape(splitLabel)}${count > 1 ? ` · ${currencyFormatter.format(perShare)} each` : ''}</span>
                    ${
                        this.viewOnly
                            ? ''
                            : `<div class="expense-actions">
                        <button class="icon-btn btn-edit" data-action="edit-expense" data-expense-id="${this.escape(expense.id)}" type="button" aria-label="Edit expense" title="Edit"><svg class="icon"><use href="#i-edit"/></svg></button>
                        <button class="icon-btn danger btn-delete" data-action="delete-expense" data-expense-id="${this.escape(expense.id)}" type="button" aria-label="Delete expense" title="Delete"><svg class="icon"><use href="#i-trash"/></svg></button>
                    </div>`
                    }
                </div>`
                        : ''
                }
                ${fxDetails}
            </article>
        `;
    },

    renderFxSourcesDetails(expense) {
        const original = this.getExpenseOriginal(expense);
        const items = (expense?.fx?.sources || [])
            .map((source) => {
                if (!source) return null;
                if (source.kind === 'manual') {
                    const rate = Number(source.rateToBase);
                    if (!Number.isFinite(rate) || rate <= 0) return null;
                    return `<li>${formatMoney(source.amount, original.currency)} at ${roundMoney(rate)} LKR/${this.escape(original.currency)}</li>`;
                }

                if (source.kind === 'conversion') {
                    const conversion = this.getConversionById(source.conversionId);
                    if (!conversion) return `<li>${formatMoney(source.amount, original.currency)} from deleted conversion</li>`;
                    const lotRate = this.getConversionLotRate(conversion);
                    const rateLabel = lotRate === null ? '' : ` @ ${roundMoney(lotRate)} LKR/${this.escape(conversion.to.currency)}`;
                    const label = `${formatMoney(source.amount, conversion.to.currency)} from ${formatMoney(
                        conversion.from.amount,
                        conversion.from.currency
                    )} -> ${formatMoney(conversion.to.amount, conversion.to.currency)}${rateLabel}`;
                    return `<li>${this.escape(label)}</li>`;
                }
                return null;
            })
            .filter(Boolean)
            .join('');

        if (!items) return '';
        return `
            <details>
                <summary class="text-muted">Conversions used</summary>
                <ul class="fx-breakdown">${items}</ul>
            </details>
        `;
    },

    renderExpenseList() {
        const container = this.elements.expenseListContainer;
        if (this.expenseDrag) {
            // Don't pull the list out from under a drag; render once it's dropped.
            this.expenseListRenderPending = true;
            return;
        }
        this.expenseListRenderPending = false;
        if (this.elements.expenseSearchWrap) this.elements.expenseSearchWrap.hidden = this.expenses.length < 5;

        if (this.expenses.length === 0 && this.viewOnly) {
            container.innerHTML = `
                <div class="empty-state">
                    <svg class="icon" aria-hidden="true"><use href="#i-receipt"/></svg>
                    <strong>No expenses yet</strong>
                </div>`;
            return;
        }

        if (this.expenses.length === 0) {
            container.innerHTML = `
                <div class="empty-state">
                    <svg class="icon" aria-hidden="true"><use href="#i-receipt"/></svg>
                    <strong>No expenses yet</strong>
                    <span>${this.people.length < 2 ? 'Add people first, then log what each person paid.' : 'Log the first thing someone paid for.'}</span>
                    <button class="btn btn-sm btn-primary" data-goto="${this.people.length < 2 ? 'people' : 'add-expense'}" type="button">${
                this.people.length < 2 ? 'Add people' : 'Add expense'
            }</button>
                </div>`;
            return;
        }

        const query = this.expenseSearch.trim().toLowerCase();
        const visible = this.getExpensesInDisplayOrder().filter((expense) => {
            if (!query) return true;
            return [expense.description, expense.payer, ...expense.for].some((value) => String(value).toLowerCase().includes(query));
        });

        const total = this.expenses.reduce((sum, expense) => sum + (Number(expense.amount) || 0), 0);
        const summary = `
            <div class="expense-summary">
                <span>${this.expenses.length} expense${this.expenses.length === 1 ? '' : 's'}</span>
                <span>Total <strong>${currencyFormatter.format(total)}</strong></span>
            </div>`;

        container.innerHTML =
            summary +
            (visible.length === 0
                ? '<p class="empty-message">No expenses match your search</p>'
                : visible.map((expense) => this.expenseCardHtml(expense, { sortable: !query && this.expenses.length > 1 })).join(''));
    },

    editExpense(expenseId) {
        if (this.guardViewOnly()) return;
        const expense = this.expenses.find((item) => item.id === expenseId);
        if (!expense) return;

        this.editingExpenseId = expense.id;
        this.elements.payerSelect.value = expense.payer;

        const original = this.getExpenseOriginal(expense);
        this.elements.expenseCurrencyInput.value = normalizeCurrency(original.currency);
        this.elements.amountInput.value = String(original.amount);
        this.elements.descriptionInput.value = expense.description;

        if (normalizeCurrency(original.currency) !== BASE_CURRENCY) {
            const method = expense?.fx?.method === 'allocations' ? 'allocations' : 'manual';
            this.elements.fxMethodSelect.value = method;
            this.elements.fxRateInput.value =
                method === 'manual' && Number.isFinite(Number(expense?.fx?.rateToBase)) ? String(expense.fx.rateToBase) : '';
            this.fxAllocationsContextKey = null;
        } else {
            this.elements.fxMethodSelect.value = 'manual';
            this.elements.fxRateInput.value = '';
            this.fxAllocationsContextKey = null;
        }

        this.refreshExpenseFxUI();

        this.elements.beneficiariesContainer.querySelectorAll('.beneficiary-checkbox').forEach((checkbox) => {
            checkbox.checked = expense.for.includes(checkbox.value);
        });
        this.updateSplitPreview();

        this.elements.submitExpenseBtn.textContent = 'Save Changes';
        if (this.elements.expenseFormTitle) this.elements.expenseFormTitle.textContent = 'Edit expense';
        this.elements.cancelEditBtn.hidden = false;

        showPage('add-expense');
    },

    cancelEdit() {
        const wasEditing = !!this.editingExpenseId;
        this.resetExpenseForm();
        if (wasEditing) showPage('expenses');
    },

    getBalanceBreakdown(person) {
        const paid = [];
        const shares = [];
        let paidTotal = 0;
        let sharesTotal = 0;

        this.expenses.forEach((expense) => {
            if (!Array.isArray(expense.for) || expense.for.length === 0) return;
            const amount = Number(expense.amount) || 0;
            const description = expense.description || 'Expense';

            if (expense.payer === person) {
                paidTotal += amount;
                paid.push({ description, amount });
            }

            if (expense.for.includes(person)) {
                const share = amount / expense.for.length;
                sharesTotal += share;
                shares.push({ description, amount, count: expense.for.length, share });
            }
        });

        return { paid, shares, paidTotal, sharesTotal, net: paidTotal - sharesTotal };
    },

    renderBalanceBreakdown(person) {
        const { paid, shares, paidTotal, sharesTotal, net } = this.getBalanceBreakdown(person);
        const fmt = (value) => currencyFormatter.format(value);

        const paidLines = paid
            .map((item) => `<li><span>Paid · ${this.escape(item.description)}</span><span>+${fmt(item.amount)}</span></li>`)
            .join('');
        const shareLines = shares
            .map(
                (item) =>
                    `<li><span>Share · ${this.escape(item.description)} (${fmt(item.amount)} ÷ ${item.count})</span><span>−${fmt(item.share)}</span></li>`
            )
            .join('');

        const netStatus = net > EPSILON ? 'owed' : net < -EPSILON ? 'owes' : 'settled';
        return `
            <ul class="balance-breakdown">
                ${paidLines || '<li class="text-muted">Paid nothing</li>'}
                ${shareLines || '<li class="text-muted">No shares</li>'}
                <li class="balance-breakdown-net">
                    <span>Net: ${fmt(paidTotal)} − ${fmt(sharesTotal)}</span>
                    <span>${net >= 0 ? '+' : '−'}${fmt(Math.abs(net))} (${netStatus})</span>
                </li>
            </ul>
        `;
    },

    renderBalances() {
        const balances = this.calculateBalances();
        const entries = Object.entries(balances);
        const displayableBalances = entries.filter(([, balance]) => Math.abs(balance) > EPSILON).sort((a, b) => b[1] - a[1]);
        const settled = entries.filter(([, balance]) => Math.abs(balance) <= EPSILON).map(([person]) => person);

        if (this.elements.balancesSettleBtn) this.elements.balancesSettleBtn.hidden = displayableBalances.length === 0;

        if (displayableBalances.length === 0) {
            this.elements.balancesContainer.innerHTML =
                this.expenses.length === 0
                    ? `<div class="empty-state">
                        <svg class="icon" aria-hidden="true"><use href="#i-scale"/></svg>
                        <strong>No balances yet</strong>
                        <span>Balances appear once expenses are added.</span>
                    </div>`
                    : this.allSettledHtml();
            return;
        }

        const maxAbs = Math.max(...displayableBalances.map(([, balance]) => Math.abs(balance)));

        this.elements.balancesContainer.innerHTML =
            displayableBalances
                .map(([person, balance]) => {
                    const status = balance > 0 ? 'is owed' : 'owes';
                    const cssClass = balance > 0 ? 'balance-positive' : 'balance-negative';
                    const openAttr = this.expandedBalances[person] ? ' open' : '';
                    const width = maxAbs > 0 ? Math.max(4, Math.round((Math.abs(balance) / maxAbs) * 100)) : 0;
                    return `
                    <details class="balance-item ${cssClass}" data-person="${this.escape(person)}"${openAttr}>
                        <summary>
                            ${this.avatarHtml(person)}
                            <span class="balance-person">
                                <span>${this.escape(person)}</span>
                                <span class="balance-bar" aria-hidden="true"><span style="width:${width}%"></span></span>
                            </span>
                            <span class="balance-amount">
                                <span class="balance-status">${status}</span>
                                <span>${currencyFormatter.format(Math.abs(balance))}</span>
                            </span>
                            <svg class="icon icon-sm balance-chevron" aria-hidden="true"><use href="#i-chevron"/></svg>
                        </summary>
                        ${this.renderBalanceBreakdown(person)}
                    </details>
                `;
                })
                .join('') +
            (settled.length > 0 ? `<p class="settled-list">Settled up: ${settled.map((person) => this.escape(person)).join(', ')}</p>` : '');
    },

    allSettledHtml() {
        return `
            <div class="all-settled">
                <span class="check-circle"><svg class="icon" aria-hidden="true"><use href="#i-check"/></svg></span>
                <strong>All settled up</strong>
                <span>No settlements needed</span>
            </div>`;
    },

    settlementItemHtml(settlement) {
        return `
            <div class="settlement-item">
                <span class="settlement-parties" aria-hidden="true">${this.avatarHtml(settlement.from, 'sm')}<svg class="icon"><use href="#i-arrow"/></svg>${this.avatarHtml(settlement.to, 'sm')}</span>
                <span class="settlement-text"><strong>${this.escape(settlement.from)}</strong> pays <strong>${this.escape(settlement.to)}</strong></span>
                <span class="settlement-amount">${currencyFormatter.format(settlement.amount)}</span>
            </div>
        `;
    },

    renderSettlements() {
        const container = this.elements.settlementsContainer;
        const shareBtn = this.elements.shareSettlementsBtn;

        if (!this.smartSettlement && !this.collectorPerson) {
            container.innerHTML = '<p class="empty-message">Please select a collector person</p>';
            if (shareBtn) shareBtn.hidden = true;
            return;
        }

        const settlements = this.getSettlementsForDisplay();
        if (shareBtn) shareBtn.hidden = settlements.length === 0;

        if (settlements.length === 0) {
            container.innerHTML =
                this.expenses.length === 0
                    ? `<div class="empty-state">
                        <svg class="icon" aria-hidden="true"><use href="#i-swap"/></svg>
                        <strong>Nothing to settle yet</strong>
                        <span>No settlements needed until expenses are added.</span>
                    </div>`
                    : this.allSettledHtml();
            return;
        }

        container.innerHTML = settlements.map((settlement) => this.settlementItemHtml(settlement)).join('');
    },

    escape(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }
};

if (typeof window !== 'undefined') {
    window.__gananApp = app;
}

document.addEventListener('DOMContentLoaded', () => {
    app.initElements();
    const viewShareToken = app.getViewShareTokenFromUrl();
    if (viewShareToken) {
        // A view-only link: show that shared session only, read-only, without signing in.
        app.enterViewOnlyMode(viewShareToken);
    } else if (!app.loadRemoteCache()) {
        // If the last visit was signed in, show that account's sessions right away from the
        // on-device copy (instead of this device's local sessions) while sign-in is restored.
        app.loadLocalState();
    }
    app.initFirebaseAndAuth();
    app.syncSettlementControls();

    // Send a pending save right away when the app is hidden, closed or reloaded, instead of
    // waiting for the save timer (which a reload would cancel).
    const flushBeforeLeaving = () => {
        app.flushPendingRemoteSave();
        app.writeRemoteCache();
    };
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushBeforeLeaving();
    });
    window.addEventListener('pagehide', flushBeforeLeaving);

    const runSafely = (label, fn) => async (...args) => {
        try {
            await fn(...args);
        } catch (error) {
            console.error(`${label} failed:`, error);
            toast(friendlyAuthError(error, `${label} failed.`), { type: 'error' });
        }
    };

    // --- Navigation ---------------------------------------------------------
    document.getElementById('appNav').addEventListener('click', (event) => {
        const button = event.target.closest('button[data-page]');
        if (!button) return;
        showPage(button.getAttribute('data-page'));
    });

    document.getElementById('moreSheet').addEventListener('click', (event) => {
        const button = event.target.closest('button[data-page]');
        if (!button) return;
        showPage(button.getAttribute('data-page'));
    });

    document.getElementById('moreBtn').addEventListener('click', toggleMenu);
    document.getElementById('moreBackdrop').addEventListener('click', closeMenu);

    // Any element with data-goto (or legacy data-target) navigates to that page.
    document.addEventListener('click', (event) => {
        const link = event.target.closest('[data-goto], .btn-home[data-target]');
        if (!link) return;
        showPage(link.getAttribute('data-goto') || link.getAttribute('data-target'));
    });

    window.addEventListener('popstate', (event) => {
        app.closeSessionMenu();
        if (app.invitePersonModalResolver) {
            app.closeInvitePersonModal(null);
        }
        showPage(event.state?.page || getPageFromHash() || 'home', { push: false });
    });

    // --- Top-bar session switcher ------------------------------------------
    app.elements.sessionChip?.addEventListener('click', () => {
        if (app.viewOnly) return;
        app.toggleSessionMenu();
    });

    app.elements.sessionMenu?.addEventListener('click', (event) => {
        const item = event.target.closest('.session-menu-item');
        if (!item) return;
        const sessionId = item.getAttribute('data-session-id');
        const action = item.getAttribute('data-session-action');
        app.closeSessionMenu();
        if (sessionId) {
            app.switchSessionFromUi(sessionId);
            return;
        }
        if (action === 'manage' || action === 'new') {
            showPage('sessions');
            if (action === 'new') app.elements.newSessionNameInput?.focus();
        }
    });

    app.elements.sessionMenu?.addEventListener('keydown', (event) => {
        const items = Array.from(app.elements.sessionMenu.querySelectorAll('.session-menu-item'));
        const index = items.indexOf(document.activeElement);
        let next = null;
        if (event.key === 'ArrowDown') next = items[(index + 1) % items.length];
        else if (event.key === 'ArrowUp') next = items[(index - 1 + items.length) % items.length];
        else if (event.key === 'Home') next = items[0];
        else if (event.key === 'End') next = items[items.length - 1];
        else if (event.key === 'Tab') app.closeSessionMenu();
        if (next) {
            event.preventDefault();
            next.focus();
        }
    });

    // Close the switcher on a tap/click outside it, or with Escape.
    document.addEventListener('pointerdown', (event) => {
        if (!app.isSessionMenuOpen()) return;
        if (app.elements.sessionMenu.contains(event.target) || app.elements.sessionChip.contains(event.target)) return;
        app.closeSessionMenu();
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && app.isSessionMenuOpen()) {
            event.preventDefault();
            app.closeSessionMenu({ focusChip: true });
        }
    });

    // --- Sessions -----------------------------------------------------------
    app.elements.sessionSelect.addEventListener('change', (event) => {
        app.switchSessionFromUi(event.target.value);
    });

    app.elements.createSessionBtn.addEventListener('click', async () => {
        const name = app.elements.newSessionNameInput.value;
        app.elements.newSessionNameInput.value = '';
        try {
            await app.createSession(name);
            toast(`Created "${String(name || '').trim() || app.getActiveSession()?.name || 'session'}".`, { type: 'success' });
            showPage('home');
        } catch (error) {
            console.error('Failed to create session:', error);
            app.pendingActiveSessionId = null;
            toast('Failed to create session.', { type: 'error' });
        }
    });

    app.elements.newSessionNameInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            app.elements.createSessionBtn.click();
        }
    });

    app.elements.renameSessionBtn.addEventListener('click', async () => {
        const name = app.elements.renameSessionNameInput.value;
        if (!String(name || '').trim()) {
            toast('Enter a new name for the session.', { type: 'error' });
            app.elements.renameSessionNameInput.focus();
            return;
        }
        app.elements.renameSessionNameInput.value = '';
        app.elements.renameSessionNameInput.blur();
        try {
            await app.renameActiveSession(name);
        } catch (error) {
            console.error('Failed to rename session:', error);
            toast('Failed to rename session.', { type: 'error' });
        }
    });

    app.elements.renameSessionNameInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            app.elements.renameSessionBtn.click();
        }
    });

    app.elements.deleteSessionBtn.addEventListener('click', async () => {
        try {
            await app.deleteActiveSession();
        } catch (error) {
            console.error('Failed to delete session:', error);
            const code = error?.code ? ` (${error.code})` : '';
            toast(`Failed to delete session${code}.`, { type: 'error' });
        }
    });

    app.elements.leaveSessionBtn?.addEventListener('click', runSafely('Leaving session', () => app.leaveActiveSession()));

    app.elements.copyInviteBtn?.addEventListener('click', () => app.copyInviteLink());
    app.elements.shareInviteBtn?.addEventListener('click', () => app.shareInviteLink());
    app.elements.createViewShareBtn?.addEventListener('click', runSafely('Creating view-only link', () => app.createViewShare()));
    app.elements.copyViewShareBtn?.addEventListener('click', () => app.copyViewShareLink());
    app.elements.shareViewShareBtn?.addEventListener('click', () => app.shareViewShareLink());
    app.elements.revokeViewShareBtn?.addEventListener('click', runSafely('Turning off view-only link', () => app.revokeViewShare()));

    // --- Invite modal -------------------------------------------------------
    app.elements.invitePersonForm?.addEventListener('submit', (event) => {
        event.preventDefault();
        app.submitInvitePersonModal();
    });

    app.elements.invitePersonCancelBtn?.addEventListener('click', () => {
        app.closeInvitePersonModal(null);
    });

    app.elements.invitePersonModal?.addEventListener('click', (event) => {
        if (event.target === app.elements.invitePersonModal) {
            app.closeInvitePersonModal(null);
        }
    });

    // Selecting an existing person clears the "new name" field and vice versa.
    app.elements.invitePersonExistingList?.addEventListener('change', () => {
        if (app.elements.invitePersonNewNameInput) app.elements.invitePersonNewNameInput.value = '';
    });
    app.elements.invitePersonNewNameInput?.addEventListener('input', () => {
        if (!app.elements.invitePersonNewNameInput.value) return;
        app.elements.invitePersonExistingList?.querySelectorAll('input[type="radio"]').forEach((radio) => {
            radio.checked = false;
        });
    });

    // --- Auth ---------------------------------------------------------------
    app.elements.authSignedOutView?.addEventListener('submit', (event) => {
        event.preventDefault();
    });

    const withBusy = (button, fn) => async () => {
        if (!button || button.disabled) return;
        button.disabled = true;
        try {
            await fn();
        } finally {
            button.disabled = false;
        }
    };

    app.elements.loginBtn?.addEventListener(
        'click',
        withBusy(app.elements.loginBtn, runSafely('Login', () => app.loginWithEmail()))
    );

    app.elements.signupBtn?.addEventListener(
        'click',
        withBusy(app.elements.signupBtn, runSafely('Sign up', () => app.signUpWithEmail()))
    );

    app.elements.forgotPasswordBtn?.addEventListener('click', runSafely('Password reset', () => app.sendPasswordReset()));

    app.elements.googleLoginBtn?.addEventListener(
        'click',
        withBusy(app.elements.googleLoginBtn, async () => {
            try {
                await app.loginWithGoogle();
            } catch (error) {
                console.error('Google sign-in failed:', error);
                if (error?.code === 'auth/popup-closed-by-user' || error?.code === 'auth/cancelled-popup-request') {
                    return;
                }
                toast(friendlyAuthError(error, 'Google sign-in failed'), { type: 'error' });
            }
        })
    );

    app.elements.uploadLocalSessionsBtn?.addEventListener('click', runSafely('Upload', () => app.uploadLocalSessionsToFirestore()));

    app.elements.logoutBtn?.addEventListener('click', runSafely('Logout', () => app.logout()));

    app.elements.authEmailInput?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            app.elements.authPasswordInput?.focus();
        }
    });

    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        if (app.invitePersonModalResolver) {
            app.closeInvitePersonModal(null);
            return;
        }
        if (isMenuOpen()) closeMenu();
    });

    // --- People -------------------------------------------------------------
    app.elements.peopleList.addEventListener('click', (event) => {
        const actionButton = event.target.closest('[data-action]');
        if (!actionButton) return;

        const action = actionButton.getAttribute('data-action');
        const person = actionButton.getAttribute('data-person');
        if (!person) return;

        if (action === 'rename-person') {
            app.renamePerson(person);
            return;
        }
        if (action === 'remove-person') {
            app.removePerson(person);
        }
    });

    app.elements.memberListContainer?.addEventListener('click', async (event) => {
        const actionButton = event.target.closest('[data-action]');
        if (!actionButton) return;

        const action = actionButton.getAttribute('data-action');
        const uid = actionButton.getAttribute('data-uid');
        if (!uid) return;

        try {
            if (action === 'rename-member') {
                await app.renameSessionMember(uid);
                return;
            }
            if (action === 'remove-member') {
                await app.removeSessionMember(uid);
            }
        } catch (error) {
            console.error('Session member action failed:', error);
            toast(error?.message || 'Member action failed.', { type: 'error' });
        }
    });

    document.getElementById('addPersonBtn').addEventListener('click', () => {
        const name = app.elements.personInput.value.trim();
        if (!name) {
            app.elements.personInput.focus();
            return;
        }

        if (app.addPerson(name)) {
            app.elements.personInput.value = '';
        }
        app.elements.personInput.focus();
    });

    app.elements.personInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            document.getElementById('addPersonBtn').click();
        }
    });

    // --- Balances & expenses ------------------------------------------------
    app.elements.balancesContainer.addEventListener(
        'toggle',
        (event) => {
            const details = event.target;
            if (!details || !details.classList || !details.classList.contains('balance-item')) return;
            const person = details.getAttribute('data-person');
            if (!person) return;
            if (details.open) {
                app.expandedBalances[person] = true;
            } else {
                delete app.expandedBalances[person];
            }
        },
        true
    );

    app.elements.expenseListContainer.addEventListener('click', (event) => {
        const actionButton = event.target.closest('[data-action][data-expense-id]');
        if (!actionButton) return;
        const expenseId = actionButton.getAttribute('data-expense-id');
        const action = actionButton.getAttribute('data-action');

        if (action === 'edit-expense') {
            app.editExpense(expenseId);
            return;
        }
        if (action === 'delete-expense') {
            app.deleteExpense(expenseId);
        }
    });

    app.initExpenseReorder();

    app.elements.expenseSearchInput?.addEventListener('input', (event) => {
        app.expenseSearch = event.target.value || '';
        app.renderExpenseList();
    });

    app.elements.cancelEditBtn.addEventListener('click', () => app.cancelEdit());

    document.getElementById('selectAllBtn').addEventListener('click', () => {
        app.elements.beneficiariesContainer.querySelectorAll('.beneficiary-checkbox').forEach((checkbox) => {
            checkbox.checked = true;
        });
        app.updateSplitPreview();
    });

    document.getElementById('deselectAllBtn').addEventListener('click', () => {
        app.elements.beneficiariesContainer.querySelectorAll('.beneficiary-checkbox').forEach((checkbox) => {
            checkbox.checked = false;
        });
        app.updateSplitPreview();
    });

    const refreshExpenseFxUI = () => {
        app.refreshExpenseFxUI();
        app.updateSplitPreview();
    };
    app.elements.expenseCurrencyInput.addEventListener('input', refreshExpenseFxUI);
    app.elements.payerSelect.addEventListener('change', refreshExpenseFxUI);
    app.elements.amountInput.addEventListener('input', refreshExpenseFxUI);
    app.elements.beneficiariesContainer.addEventListener('change', () => app.updateSplitPreview());
    app.elements.fxMethodSelect.addEventListener('change', refreshExpenseFxUI);
    app.elements.fxRateInput.addEventListener('input', refreshExpenseFxUI);
    app.elements.fxAllocationsContainer.addEventListener('input', refreshExpenseFxUI);

    app.elements.fxAutoFillBtn.addEventListener('click', () => {
        const payer = app.elements.payerSelect.value;
        const currency = normalizeCurrency(app.elements.expenseCurrencyInput.value);
        const originalAmount = Number.parseFloat(app.elements.amountInput.value);
        const editingExpenseId = app.getEditingExpenseId();
        const lots = payer ? app.getAvailableLots(payer, currency, { excludeExpenseId: editingExpenseId }) : [];

        app.clearAllocations(app.elements.fxAllocationsContainer);
        app.autoFillAllocations(app.elements.fxAllocationsContainer, lots, originalAmount);
        app.refreshExpenseFxUI();
    });

    app.elements.fxClearAllocationsBtn.addEventListener('click', () => {
        app.clearAllocations(app.elements.fxAllocationsContainer);
        app.refreshExpenseFxUI();
    });

    app.elements.expenseForm.addEventListener('submit', (event) => {
        event.preventDefault();
        if (app.guardViewOnly()) return;

        const payer = app.elements.payerSelect.value;
        const currency = normalizeCurrency(app.elements.expenseCurrencyInput.value);
        const originalAmount = Number.parseFloat(app.elements.amountInput.value);
        const description = app.elements.descriptionInput.value;
        const beneficiaries = Array.from(app.elements.beneficiariesContainer.querySelectorAll('.beneficiary-checkbox:checked'), (checkbox) => checkbox.value);

        if (app.people.length === 0) {
            toast('Add people to this session first.', { type: 'error', action: { label: 'Add people', onClick: () => showPage('people') } });
            return;
        }

        if (!Number.isFinite(originalAmount) || originalAmount <= 0) {
            toast('Enter an amount greater than zero.', { type: 'error' });
            app.elements.amountInput.focus();
            return;
        }

        if (!payer) {
            toast('Choose who paid.', { type: 'error' });
            app.elements.payerSelect.focus();
            return;
        }

        if (beneficiaries.length === 0) {
            toast('Select at least one person to split with.', { type: 'error' });
            return;
        }

        let baseAmount = originalAmount;
        let fx = undefined;

        const existingExpense = app.editingExpenseId ? app.expenses.find((expense) => expense.id === app.editingExpenseId) || null : null;
        const expenseId = existingExpense?.id || generateId('exp');
        const createdAt = existingExpense?.createdAt || Date.now();

        if (currency !== BASE_CURRENCY) {
            const method = app.elements.fxMethodSelect.value || 'manual';

            if (method === 'manual') {
                const rate = Number.parseFloat(app.elements.fxRateInput.value);
                if (!Number.isFinite(rate) || rate <= 0) {
                    toast('Please enter a valid exchange rate to LKR', { type: 'error' });
                    return;
                }
                baseAmount = roundMoney(originalAmount * rate);
                fx = { method: 'manual', rateToBase: rate, sources: [{ kind: 'manual', amount: originalAmount, rateToBase: rate }] };
            } else if (method === 'allocations') {
                const sources = app.readAllocationSourcesFromContainer(app.elements.fxAllocationsContainer);
                const sumOriginal = sources.reduce((sum, source) => sum + Number(source.amount || 0), 0);
                if (Math.abs(sumOriginal - originalAmount) >= EPSILON) {
                    toast('Allocations must match the expense amount', { type: 'error' });
                    return;
                }

                const lots = app.getAvailableLots(payer, currency, { excludeExpenseId: expenseId });
                const lotMap = new Map(lots.map(({ conversion, remaining }) => [conversion.id, remaining]));
                const requested = {};
                for (const source of sources) {
                    const conversion = app.getConversionById(source.conversionId);
                    if (!conversion || conversion.person !== payer || normalizeCurrency(conversion.to.currency) !== currency) {
                        toast('One or more allocations are invalid for this payer/currency', { type: 'error' });
                        return;
                    }
                    requested[source.conversionId] = (requested[source.conversionId] || 0) + source.amount;
                }

                for (const [conversionId, requestedAmount] of Object.entries(requested)) {
                    const available = lotMap.get(conversionId);
                    if (!Number.isFinite(available) || requestedAmount > available + EPSILON) {
                        toast('One or more allocations exceed remaining converted funds', { type: 'error' });
                        return;
                    }
                }

                const cost = app.computeSourcesLkrCost(sources);
                if (cost === null) {
                    toast('Failed to compute cost from allocations', { type: 'error' });
                    return;
                }
                baseAmount = roundMoney(cost);
                fx = { method: 'allocations', sources };
            } else {
                toast('Unsupported FX method', { type: 'error' });
                return;
            }
        } else {
            baseAmount = roundMoney(originalAmount);
        }

        const payload = {
            id: expenseId,
            payer,
            amount: baseAmount,
            original: { amount: originalAmount, currency },
            fx,
            for: beneficiaries,
            description: description?.trim() || 'No description',
            createdAt
        };

        const result = app.upsertExpense(payload);
        app.resetExpenseForm();
        if (result === 'updated') {
            toast('Expense updated.', { type: 'success' });
            showPage('expenses');
        } else if (result === 'added') {
            toast(`Added "${payload.description}" · ${formatMoney(payload.amount, BASE_CURRENCY)}`, {
                type: 'success',
                action: { label: 'View', onClick: () => showPage('expenses') }
            });
        }
    });

    const refreshConversionFundingUI = () => app.refreshConversionFundingUI();
    app.elements.conversionPersonSelect.addEventListener('change', refreshConversionFundingUI);
    app.elements.conversionFromCurrency.addEventListener('input', refreshConversionFundingUI);
    app.elements.conversionToCurrency.addEventListener('input', refreshConversionFundingUI);
    app.elements.conversionFromAmount.addEventListener('input', refreshConversionFundingUI);
    app.elements.conversionToAmount.addEventListener('input', refreshConversionFundingUI);
    app.elements.conversionFundingMethodSelect.addEventListener('change', refreshConversionFundingUI);
    app.elements.conversionFromRateToLkrInput.addEventListener('input', refreshConversionFundingUI);
    app.elements.conversionAllocationsContainer.addEventListener('input', refreshConversionFundingUI);

    app.elements.conversionAutoFillBtn.addEventListener('click', () => {
        const person = app.elements.conversionPersonSelect.value;
        const fromCurrency = normalizeCurrency(app.elements.conversionFromCurrency.value);
        const fromAmount = Number.parseFloat(app.elements.conversionFromAmount.value);
        const lots = person ? app.getAvailableLots(person, fromCurrency) : [];

        app.clearAllocations(app.elements.conversionAllocationsContainer);
        app.autoFillAllocations(app.elements.conversionAllocationsContainer, lots, fromAmount);
        app.refreshConversionFundingUI();
    });

    app.elements.conversionClearAllocationsBtn.addEventListener('click', () => {
        app.clearAllocations(app.elements.conversionAllocationsContainer);
        app.refreshConversionFundingUI();
    });

    app.elements.conversionForm.addEventListener('submit', (event) => {
        event.preventDefault();
        if (app.guardViewOnly()) return;

        const person = app.elements.conversionPersonSelect.value;
        const fromCurrency = normalizeCurrency(app.elements.conversionFromCurrency.value);
        const toCurrency = normalizeCurrency(app.elements.conversionToCurrency.value);
        const fromAmount = Number.parseFloat(app.elements.conversionFromAmount.value);
        const toAmount = Number.parseFloat(app.elements.conversionToAmount.value);
        const note = app.elements.conversionNoteInput.value?.trim() || '';

        if (!person) {
            toast('Please select a person', { type: 'error' });
            return;
        }

        if (!Number.isFinite(fromAmount) || fromAmount <= 0 || !Number.isFinite(toAmount) || toAmount <= 0) {
            toast('Please enter valid conversion amounts', { type: 'error' });
            return;
        }

        if (fromCurrency === toCurrency) {
            toast('From and to currencies must be different', { type: 'error' });
            return;
        }

        let lkrCost = 0;
        let funding = undefined;

        if (fromCurrency === BASE_CURRENCY) {
            lkrCost = roundMoney(fromAmount);
            funding = { method: 'base', sources: [{ kind: 'manual', amount: fromAmount, rateToBase: 1 }] };
        } else {
            const method = app.elements.conversionFundingMethodSelect.value || 'allocations';

            if (method === 'manual') {
                const rate = Number.parseFloat(app.elements.conversionFromRateToLkrInput.value);
                if (!Number.isFinite(rate) || rate <= 0) {
                    toast('Please enter a valid LKR rate for the from-currency', { type: 'error' });
                    return;
                }
                lkrCost = roundMoney(fromAmount * rate);
                funding = { method: 'manual', rateToBase: rate, sources: [{ kind: 'manual', amount: fromAmount, rateToBase: rate }] };
            } else if (method === 'allocations') {
                const sources = app.readAllocationSourcesFromContainer(app.elements.conversionAllocationsContainer);
                const sumFrom = sources.reduce((sum, source) => sum + Number(source.amount || 0), 0);
                if (Math.abs(sumFrom - fromAmount) >= EPSILON) {
                    toast('Allocations must match the from amount', { type: 'error' });
                    return;
                }

                const lots = app.getAvailableLots(person, fromCurrency);
                const lotMap = new Map(lots.map(({ conversion, remaining }) => [conversion.id, remaining]));
                const requested = {};
                for (const source of sources) {
                    const conversion = app.getConversionById(source.conversionId);
                    if (!conversion || conversion.person !== person || normalizeCurrency(conversion.to.currency) !== fromCurrency) {
                        toast('One or more allocations are invalid for this person/currency', { type: 'error' });
                        return;
                    }
                    requested[source.conversionId] = (requested[source.conversionId] || 0) + source.amount;
                }

                for (const [conversionId, requestedAmount] of Object.entries(requested)) {
                    const available = lotMap.get(conversionId);
                    if (!Number.isFinite(available) || requestedAmount > available + EPSILON) {
                        toast('One or more allocations exceed remaining holdings', { type: 'error' });
                        return;
                    }
                }

                const cost = app.computeSourcesLkrCost(sources);
                if (cost === null) {
                    toast('Failed to compute conversion cost from allocations', { type: 'error' });
                    return;
                }
                lkrCost = roundMoney(cost);
                funding = { method: 'allocations', sources };
            } else {
                toast('Unsupported funding method', { type: 'error' });
                return;
            }
        }

        const conversion = {
            id: generateId('fx'),
            person,
            from: { amount: fromAmount, currency: fromCurrency },
            to: { amount: toAmount, currency: toCurrency },
            note,
            funding,
            lkrCost,
            createdAt: Date.now()
        };

        const keepPerson = person;
        app.conversions.push(conversion);
        app.elements.conversionForm.reset();
        app.elements.conversionPersonSelect.value = keepPerson;
        app.conversionAllocationsContextKey = null;
        app.refreshConversionFundingUI();
        app.render();
        toast('Conversion added.', { type: 'success' });
    });

    app.elements.conversionListContainer.addEventListener('click', (event) => {
        const deleteBtn = event.target.closest('.btn-conversion-delete');
        if (!deleteBtn) return;
        if (app.guardViewOnly()) return;

        const conversionId = deleteBtn.getAttribute('data-conv-id');
        const conversion = app.getConversionById(conversionId);
        if (!conversion) return;

        const used = app.computeConversionUsage();
        if ((used[conversionId] || 0) > EPSILON) {
            toast('This conversion is already used by an expense or another conversion and cannot be deleted.', { type: 'error' });
            return;
        }

        if (!confirm(`Delete conversion: ${conversion.person} ${formatMoney(conversion.from.amount, conversion.from.currency)} -> ${formatMoney(conversion.to.amount, conversion.to.currency)}?`)) {
            return;
        }

        app.conversions = app.conversions.filter((c) => c.id !== conversionId);
        app.pruneMissingConversionReferences();
        app.render();
        toast('Conversion deleted.');
    });

    app.elements.smartSettlementToggle.addEventListener('change', (event) => {
        if (app.guardViewOnly()) {
            app.syncSettlementControls();
            return;
        }
        app.smartSettlement = event.target.checked;
        app.syncSettlementControls();
        app.renderSettlements();
        app.renderHomeStats();
        app.save();
    });

    app.elements.collectorSelect.addEventListener('change', (event) => {
        if (app.guardViewOnly()) {
            app.syncSettlementControls();
            return;
        }
        app.collectorPerson = event.target.value || null;
        app.renderSettlements();
        app.renderHomeStats();
        app.save();
    });

    app.elements.shareSettlementsBtn?.addEventListener('click', () => app.shareSettlements());

    document.getElementById('clearAllBtn').addEventListener('click', () => {
        app.clearAll();
    });

    app.render();
    const initialPage = getPageFromHash() || 'home';
    currentPageId = null;
    showPage(initialPage, { push: false });
    try {
        window.history.replaceState({ page: initialPage }, '', window.location.href);
    } catch {}
});
