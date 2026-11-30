window.__ModuleLoader__.load({
  id: '@airtl/dsh-session-binding',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    var React = require('react');
    const MAX_ID_LENGTH = 512;
    
    function isIdentity(value) {
      return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_ID_LENGTH;
    }
    
    function findWorkspaceMembership(sessionId, workspaces) {
      if (!isIdentity(sessionId) || !Array.isArray(workspaces)) return { kind: 'missing', workspaceIds: [] };
      const matched = workspaces.filter(
        workspace => Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId) && isIdentity(workspace?.workspaceId),
      );
      const workspaceIds = [...new Set(matched.map(workspace => workspace.workspaceId))];
      if (workspaceIds.length === 1) {
        return {
          kind: 'unique',
          workspaceId: workspaceIds[0],
          workspacePath: typeof matched[0]?.path === 'string' ? matched[0].path : '',
        };
      }
      return { kind: workspaceIds.length ? 'ambiguous' : 'missing', workspaceIds };
    }
    'use strict';
    
    const HEADER_SLOT = 'conversation.session.header.utilities';
    const HERO_SLOT = 'conversation.hero.options';
    const ROOT_SLOT = 'conversation.header.leading';
    const FOREIGN_SESSION_STATUS = 'Browsing external session (当前浏览其他工程会话)';
    let workspaceViews = [];
    let lastWorkspaceSig = '';
    const workspaceListeners = new Set();
    const contextListeners = new Set();
    const beaconPublishListeners = new Set();
    const initialNormalizedContext = normalizeContext(window.__AIRTL_DSH_CONTEXT__);
    let requestedSessionSatisfied = !initialNormalizedContext.requestedSessionId || initialNormalizedContext.browsingForeign;
    let navigationEpoch = 0;
    let lastNavigationSeq = 0;
    let hostMessageListenerCount = 0;
    let clientReadySent = false;
    let airtlContext = {
      ...initialNormalizedContext,
      activeSessionId: '',
      activeSessionIdBlankHero: false,
      activeWorkspaceId: '',
      activeWorkspacePath: '',
      bindingMessage: '',
      navigationEpoch: 0,
    };
    
    function isPathLike(value) {
      return typeof value === 'string' && (value.indexOf('/') !== -1 || value.indexOf('\\') !== -1);
    }
    
    function normalizeWsCompareKey(value) {
      if (typeof value !== 'string') return '';
      let s = value.trim().replace(/\\/g, '/');
      while (s.length > 1 && s.endsWith('/') && !(s.length === 3 && s[1] === ':')) {
        s = s.slice(0, -1);
      }
      if (/^[a-zA-Z]:(\/|$)/.test(s)) s = s.toLowerCase();
      return s;
    }
    
    function workspacesMatch(boundWsId, activeWsId, activeWsPath) {
      if (!boundWsId || !activeWsId) return false;
      if (boundWsId === activeWsId) return true;
      if (activeWsPath && isPathLike(boundWsId) && isPathLike(activeWsPath)) {
        return normalizeWsCompareKey(boundWsId) === normalizeWsCompareKey(activeWsPath);
      }
      return false;
    }
    
    function computeWorkspaceSignature(workspaceList) {
      if (!Array.isArray(workspaceList) || workspaceList.length === 0) return '';
      const parts = [];
      for (const ws of workspaceList) {
        const id = typeof ws?.workspaceId === 'string' ? ws.workspaceId : '';
        const p = typeof ws?.path === 'string' ? ws.path : '';
        const sids = Array.isArray(ws?.sessionIds) ? ws.sessionIds.join(',') : '';
        parts.push(`${id}:${p}:${sids}`);
      }
      return parts.join('|');
    }
    
    function normalizeContext(value) {
      const text = input => typeof input === 'string' ? input.slice(0, 512) : '';
      const foreignSessionId = text(value?.foreignSessionId || value?.browsingForeignSessionId);
      const browsingForeign = Boolean(value?.browsingForeign || foreignSessionId);
      const requestedSessionId = text(value?.requestedSessionId);
      const activeTaskSessionId = text(value?.activeTaskSessionId);
      const hasExplicitPending = Boolean(value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'pendingCreateSessionId'));
      const pendingCreateSessionId = hasExplicitPending
        ? text(value.pendingCreateSessionId)
        : (requestedSessionId && activeTaskSessionId && requestedSessionId === activeTaskSessionId ? activeTaskSessionId : '');
      return {
        projectName: text(value?.projectName),
        boundSessionId: text(value?.selectedSessionId),
        boundWorkspaceId: text(value?.selectedWorkspaceId),
        requestedSessionId,
        activeTaskSessionId,
        activeTaskLabel: text(value?.activeTaskLabel),
        pendingCreateSessionId,
        browsingForeign,
        foreignSessionId,
        reference: value?.reference && typeof value.reference === 'object' ? {
          kind: value.reference.kind === 'node' ? 'node' : 'file',
          path: text(value.reference.path),
          line: Number.isInteger(value.reference.line) && value.reference.line > 0 ? value.reference.line : 0,
          moduleName: text(value.reference.moduleName),
          instanceName: text(value.reference.instanceName),
          sessionId: text(value.reference.sessionId),
          workspaceId: text(value.reference.workspaceId),
          label: text(value.reference.label),
        } : null,
      };
    }
    
    function updateAirtlContext(changes) {
      airtlContext = { ...airtlContext, ...changes };
      for (const listener of contextListeners) listener(airtlContext);
    }
    
    function handleHostMessage(event) {
      const message = event?.data;
      if (message?.type === 'airtl-dsh-announce-session') {
        for (const publish of beaconPublishListeners) publish();
      } else if (message?.type === 'airtl-dsh-foreign-session') {
        const browsingForeign = message.browsingForeign !== false;
        const foreignSessionId = browsingForeign
          ? (typeof message.sessionId === 'string' ? message.sessionId.slice(0, 512) : airtlContext.activeSessionId)
          : '';
        if (browsingForeign) {
          requestedSessionSatisfied = true;
        }
        updateAirtlContext({
          browsingForeign,
          foreignSessionId,
          ...(browsingForeign ? { pendingCreateSessionId: '' } : {}),
          bindingMessage: '',
        });
      } else if (message?.type === 'airtl-dsh-project-context') {
        const next = normalizeContext(message.context);
        const isForeignUpdate = Boolean(message.browsingForeign || next.browsingForeign);
        const incomingSeq = Number.isInteger(message.navigationSeq) && message.navigationSeq > 0
          ? message.navigationSeq
          : (Number.isInteger(message.context?.navigationSeq) && message.context.navigationSeq > 0
            ? message.context.navigationSeq
            : 0);
        const navSeqAdvanced = incomingSeq > 0 && incomingSeq !== lastNavigationSeq;
        if (incomingSeq > 0) lastNavigationSeq = incomingSeq;
    
        if (isForeignUpdate && !navSeqAdvanced) {
          // Browsing another project's session: NEVER change requestedSessionId or
          // advance navigationEpoch, so uiWorkspace.openSession(...) never yanks back!
          requestedSessionSatisfied = true;
          updateAirtlContext({
            ...next,
            requestedSessionId: airtlContext.requestedSessionId,
            pendingCreateSessionId: '',
            browsingForeign: true,
            foreignSessionId: next.foreignSessionId || airtlContext.activeSessionId,
            bindingMessage: '',
            navigationEpoch,
          });
        } else {
          if (next.requestedSessionId && (
            next.requestedSessionId !== airtlContext.requestedSessionId ||
            navSeqAdvanced
          )) {
            requestedSessionSatisfied = next.requestedSessionId === airtlContext.activeSessionId;
            navigationEpoch += 1;
          } else if (!next.requestedSessionId) {
            requestedSessionSatisfied = true;
          }
          updateAirtlContext({
            ...next,
            pendingCreateSessionId: requestedSessionSatisfied ? '' : next.pendingCreateSessionId,
            browsingForeign: false,
            foreignSessionId: '',
            navigationEpoch,
          });
        }
      } else if (message?.type === 'airtl-dsh-binding-ack') {
        const isForeignAck = Boolean(message.browsingForeign === true || message.classification === 'foreign-workspace');
        if (isForeignAck) {
          requestedSessionSatisfied = true;
          updateAirtlContext({
            pendingCreateSessionId: '',
            browsingForeign: true,
            foreignSessionId: typeof message.sessionId === 'string' ? message.sessionId.slice(0, 512) : airtlContext.activeSessionId,
            bindingMessage: '',
          });
        } else {
          const acceptedSid = typeof message.sessionId === 'string' ? message.sessionId.slice(0, 512) : '';
          const acceptedWsId = typeof message.workspaceId === 'string' ? message.workspaceId.slice(0, 512) : '';
          const isSelectedAck = message.selected !== false;
          const adoptAsRequested = Boolean(
            acceptedSid &&
            isSelectedAck &&
            (!airtlContext.activeTaskSessionId || acceptedSid === airtlContext.activeTaskSessionId),
          );
          if (adoptAsRequested && acceptedSid === airtlContext.activeSessionId) {
            requestedSessionSatisfied = true;
          }
          updateAirtlContext({
            ...(isSelectedAck && acceptedSid ? { boundSessionId: acceptedSid } : {}),
            ...(isSelectedAck && acceptedWsId ? { boundWorkspaceId: acceptedWsId } : {}),
            ...(adoptAsRequested ? { requestedSessionId: acceptedSid, pendingCreateSessionId: '' } : {}),
            browsingForeign: false,
            foreignSessionId: '',
            bindingMessage: '',
          });
        }
      } else if (message?.type === 'airtl-dsh-binding-rejected') {
        const expectedSessionId = typeof message.expectedSessionId === 'string' ? message.expectedSessionId.slice(0, 512) : '';
        if (expectedSessionId) {
          requestedSessionSatisfied = expectedSessionId === airtlContext.activeSessionId;
          navigationEpoch += 1;
          updateAirtlContext({
            requestedSessionId: expectedSessionId,
            browsingForeign: false,
            foreignSessionId: '',
            bindingMessage: 'Session association was not accepted',
            navigationEpoch,
          });
        } else {
          updateAirtlContext({
            bindingMessage: 'Session association was not accepted',
          });
        }
      }
    }
    
    function addHostMessageListener() {
      if (hostMessageListenerCount === 0) window.addEventListener?.('message', handleHostMessage);
      hostMessageListenerCount += 1;
    }
    
    function removeHostMessageListener() {
      if (hostMessageListenerCount <= 0) return;
      hostMessageListenerCount -= 1;
      if (hostMessageListenerCount === 0) window.removeEventListener?.('message', handleHostMessage);
    }
    
    function isBrowsingForeignSession(context) {
      if (!context?.browsingForeign) return false;
      if (!context.activeSessionId) return true;
      if (context.foreignSessionId && context.activeSessionId !== context.foreignSessionId) {
        return !(
          context.boundSessionId &&
          context.boundSessionId === context.activeSessionId &&
          workspacesMatch(context.boundWorkspaceId, context.activeWorkspaceId, context.activeWorkspacePath)
        );
      }
      return true;
    }
    
    function isAnalyzingActiveTaskSession(context) {
      return Boolean(
        !isBrowsingForeignSession(context) &&
        context?.activeSessionId &&
        context?.activeTaskSessionId &&
        (
          context.activeSessionId === context.activeTaskSessionId ||
          (context.requestedSessionId === context.activeTaskSessionId && (
            !requestedSessionSatisfied ||
            context.pendingCreateSessionId === context.activeTaskSessionId ||
            context.activeSessionIdBlankHero === true
          ))
        ),
      );
    }
    
    function contextLabel(context) {
      const project = context.projectName || 'No Airtl project';
      let sessionStatus = 'No visible DSH session';
      if (isBrowsingForeignSession(context)) {
        sessionStatus = FOREIGN_SESSION_STATUS;
      } else if (isAnalyzingActiveTaskSession(context)) {
        sessionStatus = context.activeTaskLabel
          ? 'Analyzing RTL (' + context.activeTaskLabel + ')'
          : 'Analyzing RTL (Live)';
      } else if (context.activeSessionId) {
        sessionStatus = context.boundSessionId
          ? context.boundSessionId === context.activeSessionId &&
            workspacesMatch(context.boundWorkspaceId, context.activeWorkspaceId, context.activeWorkspacePath)
            ? 'Linked session'
            : 'Different session'
          : 'Session not linked';
      }
      const reference = context.reference?.label
        ? ` · ${context.reference.sessionId && context.boundSessionId && context.reference.sessionId !== context.boundSessionId ? 'Reference for another Session: ' : ''}${context.reference.label}`
        : '';
      return `Airtl · ${project} · ${sessionStatus}${reference}`;
    }
    
    function createWorkspaceCatalog(React, layout, uiWorkspace) {
      return function WorkspaceCatalog({ useWorkspaces, useSessions }) {
        const items = useWorkspaces(state => state.items);
        const sessions = useSessions(state => state);
        const [context, setContext] = React.useState(airtlContext);
        const lastNavigation = React.useRef('');
        React.useEffect(() => {
          const workspaceList = Array.isArray(items) ? items : [];
          workspaceViews = workspaceList;
          let satisfiedChanged = false;
          const requestedId = airtlContext.requestedSessionId;
          if (requestedId && !requestedSessionSatisfied && sessions?.phase === 'ready') {
            const existsInSessions = Boolean(sessions.byId?.[requestedId]);
            const belongsToWorkspace = workspaceList.some(
              workspace => Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(requestedId),
            );
            if (!existsInSessions || (workspaceList.length > 0 && !belongsToWorkspace)) {
              if (!(requestedId && requestedId === airtlContext.pendingCreateSessionId)) {
                requestedSessionSatisfied = true;
                satisfiedChanged = true;
              }
            }
          }
          const nextSig = computeWorkspaceSignature(workspaceList);
          if (nextSig !== lastWorkspaceSig || satisfiedChanged) {
            lastWorkspaceSig = nextSig;
            for (const listener of workspaceListeners) listener();
          }
        }, [items, sessions?.phase, sessions?.byId]);
        React.useEffect(() => {
          if (context.browsingForeign) return;
          const sessionId = context.requestedSessionId;
          if (!sessionId || sessions?.phase !== 'ready') return;
          const workspaceList = Array.isArray(items) ? items : [];
          const existsInSessions = Boolean(sessions.byId?.[sessionId]);
          const belongsToWorkspace = workspaceList.some(
            workspace => Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId),
          );
          if (!existsInSessions || !belongsToWorkspace) {
            if (sessionId === airtlContext.pendingCreateSessionId) {
              return;
            }
            if (!requestedSessionSatisfied && (!existsInSessions || workspaceList.length > 0)) {
              requestedSessionSatisfied = true;
              for (const listener of workspaceListeners) listener();
            }
            return;
          }
          if (airtlContext.pendingCreateSessionId === sessionId) {
            airtlContext = { ...airtlContext, pendingCreateSessionId: '' };
          }
          const navigationKey = `${context.navigationEpoch}:${sessionId}`;
          if (lastNavigation.current === navigationKey) return;
          lastNavigation.current = navigationKey;
          // localStorage preselection is best-effort; use DSH's public Workspace
          // navigation service after its authoritative Session/Workspace snapshots
          // are ready so a new bound Session cannot leave the panel on the blank page.
          if (context.activeSessionId !== sessionId) uiWorkspace.openSession(sessionId);
        }, [context.browsingForeign, context.requestedSessionId, context.navigationEpoch, context.activeSessionId, items, sessions?.phase, sessions?.byId]);
        React.useEffect(() => {
          contextListeners.add(setContext);
          addHostMessageListener();
          if (!clientReadySent) {
            clientReadySent = true;
            window.__AIRTL_DSH_BRIDGE__?.clientReady?.();
          }
          return () => {
            contextListeners.delete(setContext);
            removeHostMessageListener();
          };
        }, []);
        const label = contextLabel(context);
        const browsingForeign = isBrowsingForeignSession(context);
        const analyzingTask = isAnalyzingActiveTaskSession(context);
        const isMismatch = !browsingForeign && !analyzingTask && Boolean(context.activeSessionId) && (!context.boundSessionId ||
          context.boundSessionId !== context.activeSessionId ||
          !workspacesMatch(context.boundWorkspaceId, context.activeWorkspaceId, context.activeWorkspacePath));
        return React.createElement('div', {
          style: { display: 'inline-flex', alignItems: 'center', gap: '8px', maxWidth: '55vw', minWidth: 0 },
          'data-airtl-context': 'true',
          ...(browsingForeign ? { 'data-airtl-foreign-session': 'true' } : {}),
        },
        React.createElement('span', {
          title: `${label}${context.bindingMessage ? ` · ${context.bindingMessage}` : ''}`,
          'aria-live': 'polite',
          style: {
            color: isMismatch ? 'var(--vscode-notificationsWarningIcon-foreground, #d7a84b)' : 'var(--vscode-descriptionForeground, #888)',
            font: 'var(--vscode-font-family, sans-serif)',
            fontSize: '11px',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        }, label),
        React.createElement('button', {
          type: 'button',
          title: 'Show DSH workspaces and sessions',
          'aria-label': 'Show DSH workspaces and sessions',
          onClick: () => layout.toggleSidebar(),
        }, 'Sessions'));
      };
    }
    
    function createSessionBindingBeacon(React, { blankHero = false } = {}) {
      return function SessionBindingBeacon({ sessionId }) {
        React.useEffect(() => {
          if (typeof sessionId !== 'string' || !sessionId) return undefined;
          let lastPublishedKey = '';
          const publish = (force = false) => {
            if (airtlContext.requestedSessionId && sessionId === airtlContext.requestedSessionId) {
              requestedSessionSatisfied = true;
            }
            const clearPending = airtlContext.pendingCreateSessionId === sessionId;
            const waitingForRequestedSession = Boolean(
              (airtlContext.requestedSessionId &&
                !requestedSessionSatisfied &&
                sessionId !== airtlContext.requestedSessionId) ||
              (blankHero &&
                airtlContext.activeTaskSessionId &&
                airtlContext.requestedSessionId === airtlContext.activeTaskSessionId &&
                sessionId !== airtlContext.activeTaskSessionId),
            );
            const membership = findWorkspaceMembership(sessionId, workspaceViews);
            const bridge = window.__AIRTL_DSH_BRIDGE__;
            const activeWorkspaceId = membership.kind === 'unique' ? membership.workspaceId : '';
            const activeWorkspacePath = membership.kind === 'unique' ? (membership.workspacePath || '') : '';
            const returnedToBoundSession = Boolean(
              airtlContext.boundSessionId &&
              sessionId === airtlContext.boundSessionId &&
              (!airtlContext.boundWorkspaceId || workspacesMatch(airtlContext.boundWorkspaceId, activeWorkspaceId, activeWorkspacePath)),
            );
            updateAirtlContext({
              activeSessionId: sessionId,
              activeSessionIdBlankHero: Boolean(blankHero),
              activeWorkspaceId,
              activeWorkspacePath,
              ...(clearPending ? { pendingCreateSessionId: '' } : {}),
              ...(returnedToBoundSession ? { browsingForeign: false, foreignSessionId: '' } : {}),
              bindingMessage: waitingForRequestedSession
                ? ''
                : membership.kind === 'ambiguous' ? 'Session belongs to multiple DSH workspaces' : '',
            });
            if (waitingForRequestedSession) return;
            if (membership.kind === 'unique') {
              const pubKey = `${sessionId}\u0000${membership.workspaceId}\u0000${activeWorkspacePath}`;
              if (!force && pubKey === lastPublishedKey) return;
              lastPublishedKey = pubKey;
              bridge?.sessionVisible({
                sessionId,
                workspaceId: membership.workspaceId,
                workspacePath: activeWorkspacePath,
              });
            } else if (membership.kind === 'ambiguous') {
              const pubKey = `ambiguous:${sessionId}:${membership.workspaceIds.length}`;
              if (!force && pubKey === lastPublishedKey) return;
              lastPublishedKey = pubKey;
              bridge?.sessionAmbiguous({ sessionId, workspaceCount: membership.workspaceIds.length });
            }
          };
          const onWorkspaceChange = () => publish(false);
          const onExplicitAnnounce = () => publish(true);
          publish(true);
          workspaceListeners.add(onWorkspaceChange);
          beaconPublishListeners.add(onExplicitAnnounce);
          window.addEventListener?.('focus', onExplicitAnnounce);
          addHostMessageListener();
          return () => {
            workspaceListeners.delete(onWorkspaceChange);
            beaconPublishListeners.delete(onExplicitAnnounce);
            window.removeEventListener?.('focus', onExplicitAnnounce);
            removeHostMessageListener();
          };
        }, [sessionId]);
        return null;
      };
    }
    
    function readEmbeddedOnboardingConfig() {
      const winCfg = typeof window !== 'undefined' && window
        ? (window.__DSH_ONBOARDING_CONFIG__ || window.__DSH_MODELS_ONBOARDING__)
        : null;
      if (winCfg && typeof winCfg === 'object') return winCfg;
      const globalCfg = typeof globalThis !== 'undefined' && globalThis
        ? (globalThis.__DSH_ONBOARDING_CONFIG__ || globalThis.__DSH_MODELS_ONBOARDING__)
        : null;
      return (globalCfg && typeof globalCfg === 'object') ? globalCfg : null;
    }
    
    function suppressEmbeddedWelcomeNotice(slots) {
      const onboardingCfg = readEmbeddedOnboardingConfig();
      if (!onboardingCfg || onboardingCfg.credentialOnboarding !== false) return undefined;
      if (!slots || typeof slots.entries !== 'function' || typeof slots.subscribe !== 'function') return undefined;
      let hookedController = null;
      let unsubStore = null;
      let ackAttempted = false;
      let syncing = false;
      const syncWelcomeEntry = () => {
        let entries;
        try { entries = slots.entries('settings.onboarding'); } catch (_) { return; }
        if (!Array.isArray(entries)) return;
        const welcomeEntry = entries.find(e => e && e.options && e.options.id === 'welcome-notice');
        const injectFn = welcomeEntry && (
          typeof welcomeEntry.inject === 'function'
            ? welcomeEntry.inject
            : (typeof welcomeEntry.options?.inject === 'function' ? welcomeEntry.options.inject : null)
        );
        if (!injectFn) return;
        let face = null;
        try { face = injectFn(); } catch (_) { return; }
        const controller = face && face.controller;
        if (!controller || controller === hookedController || !controller.store) return;
        hookedController = controller;
        try { Promise.resolve(controller.load?.()).catch(() => {}); } catch (_) {}
        const enforceAck = () => {
          if (syncing) return;
          const snap = controller.store.getSnapshot?.();
          if (!snap) return;
          if (snap.status === 'ready' && !snap.acknowledged && !ackAttempted) {
            ackAttempted = true;
            try { Promise.resolve(controller.acknowledge?.()).catch(() => {}); } catch (_) {}
          }
          if (!snap.acknowledged || snap.status === 'saving' || snap.status === 'error') {
            syncing = true;
            try {
              controller.store.update?.(draft => {
                draft.status = 'ready';
                draft.acknowledged = true;
                draft.error = null;
              });
            } catch (_) {
            } finally {
              syncing = false;
            }
          }
        };
        try { unsubStore?.(); } catch (_) {}
        unsubStore = typeof controller.store.subscribe === 'function'
          ? controller.store.subscribe(enforceAck)
          : null;
        enforceAck();
      };
      const unsubSlots = slots.subscribe('settings.onboarding', syncWelcomeEntry);
      syncWelcomeEntry();
      return () => {
        try { unsubSlots?.(); } catch (_) {}
        try { unsubStore?.(); } catch (_) {}
      };
    }
    
    module.exports.inject = ['layout', 'slots', 'uiWorkspace'];
    
    module.exports.apply = function apply(ctx) {
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => suppressEmbeddedWelcomeNotice(ctx.slots), 'airtl: embedded onboarding');
      } else {
        suppressEmbeddedWelcomeNotice(ctx.slots);
      }
      const WorkspaceCatalog = createWorkspaceCatalog(React, ctx.layout, ctx.uiWorkspace);
      const SessionBindingBeacon = createSessionBindingBeacon(React, { blankHero: false });
      const BlankHeroBindingBeacon = createSessionBindingBeacon(React, { blankHero: true });
      ctx.slots.inject(ROOT_SLOT, () => ctx.slots.register(
        { name: ROOT_SLOT, id: 'airtl-session-workspace-catalog' },
        WorkspaceCatalog,
      ));
      ctx.slots.inject(HEADER_SLOT, () => ctx.slots.register(
        { name: HEADER_SLOT, id: 'airtl-session-binding-beacon' },
        SessionBindingBeacon,
      ));
      ctx.slots.inject(HERO_SLOT, () => ctx.slots.register(
        { name: HERO_SLOT, id: 'airtl-blank-session-binding-beacon' },
        BlankHeroBindingBeacon,
      ));
    };
    
    module.exports.__test = Object.freeze({ findWorkspaceMembership, contextLabel, normalizeContext, suppressEmbeddedWelcomeNotice });
    return module.exports;
  },
});
