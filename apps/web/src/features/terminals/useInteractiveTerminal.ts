import { useCallback, useEffect, useRef, useState } from 'react';

import {
  ApiError,
  buildInteractiveTerminalEventsUrl,
  chatApi,
  releaseInteractiveTerminalControlKeepalive
} from '../../shared/api/client.js';
import { parseInteractiveTerminalEvent } from './decoders.js';
import type {
  InteractiveTerminalScreenSnapshot,
  InteractiveTerminalSnapshot
} from './types.js';

export type InteractiveTerminalStreamState =
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'closed'
  | 'error';

const SCREEN_REFRESH_BATCH_MS = 50;
const RECONNECT_DELAY_MS = 1_500;

export interface UseInteractiveTerminalOptions {
  readonly terminalId: string;
  readonly viewerId: string;
  readonly onLoseControl?: () => void;
  readonly onGenerationChanged?: (nextGeneration: number) => void;
  readonly onAuthoritativeSize?: (cols: number, rows: number) => void;
}

export interface InteractiveTerminalStateModel {
  readonly snapshot: InteractiveTerminalSnapshot | null;
  readonly screen: InteractiveTerminalScreenSnapshot | null;
  readonly loading: boolean;
  readonly notFound: boolean;
  readonly loadError: string | null;
  readonly streamState: InteractiveTerminalStreamState;
  readonly isController: boolean;
  applyAuthoritativeSnapshot: (next: InteractiveTerminalSnapshot) => void;
  refreshSnapshot: () => Promise<InteractiveTerminalSnapshot | null>;
  scheduleScreenRefresh: () => void;
  reconnectNow: () => void;
}

export function useInteractiveTerminal(
  options: UseInteractiveTerminalOptions
): InteractiveTerminalStateModel {
  const { terminalId, viewerId } = options;

  const [snapshot, setSnapshot] = useState<InteractiveTerminalSnapshot | null>(null);
  const [screen, setScreen] = useState<InteractiveTerminalScreenSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<InteractiveTerminalStreamState>('connecting');
  const [connectEpoch, setConnectEpoch] = useState(0);

  const onLoseControlRef = useRef(options.onLoseControl);
  onLoseControlRef.current = options.onLoseControl;
  const onGenerationChangedRef = useRef(options.onGenerationChanged);
  onGenerationChangedRef.current = options.onGenerationChanged;
  const onAuthoritativeSizeRef = useRef(options.onAuthoritativeSize);
  onAuthoritativeSizeRef.current = options.onAuthoritativeSize;

  const mountedRef = useRef(false);
  const snapshotRef = useRef<InteractiveTerminalSnapshot | null>(null);
  const screenRef = useRef<InteractiveTerminalScreenSnapshot | null>(null);
  const generationRef = useRef(0);
  const leaseVersionRef = useRef(0);
  const lastSseLeaseVersionRef = useRef(0);
  const connectionLastSeqRef = useRef(0);
  const expectingSnapshotRef = useRef(true);
  const isControllerRef = useRef(false);

  const eventSourceRef = useRef<EventSource | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectProbeAbortRef = useRef<AbortController | null>(null);

  const screenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const screenAbortRef = useRef<AbortController | null>(null);
  const screenInFlightRef = useRef(false);
  const screenTrailingRef = useRef(false);

  const cancelScreenRefresh = useCallback(() => {
    if (screenTimerRef.current !== null) {
      clearTimeout(screenTimerRef.current);
      screenTimerRef.current = null;
    }
    screenTrailingRef.current = false;
    if (screenAbortRef.current !== null) {
      screenAbortRef.current.abort();
      screenAbortRef.current = null;
    }
    screenInFlightRef.current = false;
  }, []);

  const stopStream = useCallback((nextState: 'closed' | 'error') => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (reconnectProbeAbortRef.current !== null) {
      reconnectProbeAbortRef.current.abort();
      reconnectProbeAbortRef.current = null;
    }
    if (eventSourceRef.current !== null) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    setStreamState(nextState);
  }, []);

  const runScreenRefresh = useCallback(async () => {
    const current = snapshotRef.current;
    if (!mountedRef.current || current === null || current.state !== 'live') return;

    const expectedTerminalId = terminalId;
    const expectedGeneration = current.generation;
    screenInFlightRef.current = true;
    screenTrailingRef.current = false;

    const controller = new AbortController();
    screenAbortRef.current = controller;

    try {
      const nextScreen = await chatApi.readInteractiveTerminalScreen(
        expectedTerminalId,
        controller.signal
      );
      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        snapshotRef.current === null ||
        snapshotRef.current.terminalId !== expectedTerminalId ||
        snapshotRef.current.generation !== expectedGeneration ||
        nextScreen.terminalId !== expectedTerminalId ||
        nextScreen.generation !== expectedGeneration
      ) {
        return;
      }
      screenRef.current = nextScreen;
      setScreen(nextScreen);
    } catch {
      // Aborted, transient network hiccup, or terminal transitioned out of live:
      // preserve the last readable same-generation screen instead of blanking.
    } finally {
      if (screenAbortRef.current === controller) {
        screenAbortRef.current = null;
        screenInFlightRef.current = false;
        if (
          !controller.signal.aborted &&
          mountedRef.current &&
          screenTrailingRef.current &&
          snapshotRef.current?.state === 'live' &&
          snapshotRef.current.generation === expectedGeneration
        ) {
          screenTrailingRef.current = false;
          if (screenTimerRef.current !== null) clearTimeout(screenTimerRef.current);
          screenTimerRef.current = setTimeout(() => {
            screenTimerRef.current = null;
            void runScreenRefresh();
          }, SCREEN_REFRESH_BATCH_MS);
        }
      }
    }
  }, [terminalId]);

  const scheduleScreenRefresh = useCallback(() => {
    if (!mountedRef.current || snapshotRef.current?.state !== 'live') return;
    if (screenInFlightRef.current) {
      screenTrailingRef.current = true;
      return;
    }
    if (screenTimerRef.current !== null) return;
    screenTimerRef.current = setTimeout(() => {
      screenTimerRef.current = null;
      void runScreenRefresh();
    }, SCREEN_REFRESH_BATCH_MS);
  }, [runScreenRefresh]);

  const applySnapshotInternal = useCallback(
    (
      next: InteractiveTerminalSnapshot,
      source: 'http' | 'sse_snapshot' | 'sse_state',
      isFreshConnectionSnapshot = false
    ) => {
      if (!mountedRef.current || next.terminalId !== terminalId) return;
      if (next.generation < generationRef.current) return;

      const prev = snapshotRef.current;
      const genAdvanced = generationRef.current > 0 && next.generation > generationRef.current;

      let effectiveControl = next.control;
      if (genAdvanced || isFreshConnectionSnapshot) {
        if (genAdvanced) {
          cancelScreenRefresh();
          onGenerationChangedRef.current?.(next.generation);
        }
        leaseVersionRef.current = next.control?.leaseVersion ?? 0;
        lastSseLeaseVersionRef.current = next.control?.leaseVersion ?? 0;
      } else if (next.state !== 'live') {
        effectiveControl = null;
      } else if (source === 'http') {
        if (next.control !== null) {
          if (next.control.leaseVersion < leaseVersionRef.current) {
            effectiveControl = prev?.control ?? null;
          } else {
            leaseVersionRef.current = next.control.leaseVersion;
          }
        }
      } else if (source === 'sse_state') {
        if (next.control !== null) {
          if (next.control.leaseVersion >= leaseVersionRef.current) {
            leaseVersionRef.current = next.control.leaseVersion;
            lastSseLeaseVersionRef.current = Math.max(
              lastSseLeaseVersionRef.current,
              next.control.leaseVersion
            );
          } else {
            effectiveControl = prev?.control ?? null;
          }
        } else if (prev?.control && prev.control.leaseVersion > lastSseLeaseVersionRef.current) {
          effectiveControl = prev.control;
        }
      } else {
        leaseVersionRef.current = Math.max(
          leaseVersionRef.current,
          next.control?.leaseVersion ?? 0
        );
        lastSseLeaseVersionRef.current = Math.max(
          lastSseLeaseVersionRef.current,
          next.control?.leaseVersion ?? 0
        );
      }

      const merged =
        effectiveControl === next.control ? next : { ...next, control: effectiveControl };

      generationRef.current = merged.generation;
      snapshotRef.current = merged;
      setSnapshot(merged);
      setLoading(false);
      setNotFound(false);
      setLoadError(null);

      const wasController = isControllerRef.current;
      const nowController = merged.state === 'live' && merged.control?.viewerId === viewerId;
      isControllerRef.current = nowController;
      if (wasController && !nowController) {
        onLoseControlRef.current?.();
      }

      if (prev === null || genAdvanced || prev.cols !== merged.cols || prev.rows !== merged.rows) {
        onAuthoritativeSizeRef.current?.(merged.cols, merged.rows);
      }

      if (merged.state === 'closed') {
        cancelScreenRefresh();
        stopStream('closed');
        return;
      }

      if (source === 'sse_state' || source === 'http') {
        if (genAdvanced) {
          screenRef.current = null;
          setScreen(null);
          if (merged.state === 'live') {
            scheduleScreenRefresh();
          }
        } else if (
          source === 'sse_state' &&
          merged.state === 'live' &&
          prev !== null &&
          (prev.cols !== merged.cols || prev.rows !== merged.rows)
        ) {
          scheduleScreenRefresh();
        }
      }
    },
    [cancelScreenRefresh, scheduleScreenRefresh, stopStream, terminalId, viewerId]
  );

  const applyAuthoritativeSnapshot = useCallback(
    (next: InteractiveTerminalSnapshot) => {
      applySnapshotInternal(next, 'http', false);
    },
    [applySnapshotInternal]
  );

  const refreshSnapshot = useCallback(async (): Promise<InteractiveTerminalSnapshot | null> => {
    try {
      const next = await chatApi.getInteractiveTerminal(terminalId);
      if (!mountedRef.current) return null;
      applySnapshotInternal(next, 'http', false);
      return next;
    } catch (error) {
      if (!mountedRef.current) return null;
      if (error instanceof ApiError && error.status === 404) {
        setLoading(false);
        setNotFound(true);
        setLoadError('找不到这个交互终端，它可能不存在或不属于当前本机工作台。');
        stopStream('error');
      }
      return null;
    }
  }, [applySnapshotInternal, stopStream, terminalId]);

  const reconnectNow = useCallback(() => {
    setConnectEpoch((epoch) => epoch + 1);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    snapshotRef.current = null;
    screenRef.current = null;
    generationRef.current = 0;
    leaseVersionRef.current = 0;
    lastSseLeaseVersionRef.current = 0;
    connectionLastSeqRef.current = 0;
    expectingSnapshotRef.current = true;
    isControllerRef.current = false;

    setSnapshot(null);
    setScreen(null);
    setLoading(true);
    setNotFound(false);
    setLoadError(null);
    setStreamState('connecting');

    const scheduleReconnect = () => {
      if (!mountedRef.current || snapshotRef.current?.state === 'closed') return;
      if (reconnectTimerRef.current !== null) return;
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        if (!mountedRef.current || snapshotRef.current?.state === 'closed') return;
        openEventStream();
      }, RECONNECT_DELAY_MS);
    };

    const probeAfterClosedStream = async () => {
      if (!mountedRef.current) return;
      if (snapshotRef.current?.state === 'closed') {
        stopStream('closed');
        return;
      }
      reconnectProbeAbortRef.current?.abort();
      const probeController = new AbortController();
      reconnectProbeAbortRef.current = probeController;

      try {
        const latest = await chatApi.getInteractiveTerminal(terminalId, probeController.signal);
        if (probeController.signal.aborted || !mountedRef.current) return;
        applySnapshotInternal(latest, 'http', false);
        if (latest.state === 'closed') {
          stopStream('closed');
          return;
        }
        setStreamState('reconnecting');
        scheduleReconnect();
      } catch (error) {
        if (probeController.signal.aborted || !mountedRef.current) return;
        if (error instanceof ApiError && error.status === 404) {
          setLoading(false);
          setNotFound(true);
          setLoadError('找不到这个交互终端，它可能不存在或不属于当前本机工作台。');
          stopStream('error');
          return;
        }
        setStreamState('reconnecting');
        scheduleReconnect();
      }
    };

    const openEventStream = () => {
      if (!mountedRef.current || snapshotRef.current?.state === 'closed') return;
      if (eventSourceRef.current !== null) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      if (typeof EventSource === 'undefined') {
        setLoadError('当前浏览器环境不支持 EventSource 实时流。');
        setLoading(false);
        setStreamState('error');
        return;
      }

      expectingSnapshotRef.current = true;
      connectionLastSeqRef.current = 0;

      const source = new EventSource(buildInteractiveTerminalEventsUrl(terminalId, viewerId));
      eventSourceRef.current = source;

      source.onopen = () => {
        if (!mountedRef.current || eventSourceRef.current !== source) return;
        expectingSnapshotRef.current = true;
        connectionLastSeqRef.current = 0;
      };

      const onSnapshotMessage = (raw: Event) => {
        if (!mountedRef.current || eventSourceRef.current !== source) return;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse((raw as MessageEvent<string>).data);
        } catch {
          return;
        }
        const event = parseInteractiveTerminalEvent(parsedJson);
        if (event === null || event.type !== 'snapshot' || event.terminalId !== terminalId) {
          return;
        }
        if (event.generation < generationRef.current) return;

        const isFresh =
          expectingSnapshotRef.current || event.generation > generationRef.current;
        if (!isFresh && event.sequence <= connectionLastSeqRef.current) return;

        expectingSnapshotRef.current = false;
        connectionLastSeqRef.current = event.sequence;
        const prevGeneration = generationRef.current;
        applySnapshotInternal(event.snapshot, 'sse_snapshot', isFresh);

        if (
          event.screen.terminalId === terminalId &&
          event.screen.generation === event.snapshot.generation
        ) {
          const keepExistingNonEmpty =
            event.snapshot.generation === prevGeneration &&
            event.snapshot.state !== 'live' &&
            event.screen.text === '' &&
            screenRef.current !== null &&
            screenRef.current.generation === event.snapshot.generation &&
            screenRef.current.text !== '';
          if (!keepExistingNonEmpty) {
            screenRef.current = event.screen;
            setScreen(event.screen);
          }
          if (
            event.snapshot.generation > prevGeneration &&
            event.snapshot.state === 'live' &&
            event.screen.text === ''
          ) {
            scheduleScreenRefresh();
          }
        }

        if (event.snapshot.state !== 'closed') {
          setStreamState('live');
        }
      };

      const onStateMessage = (raw: Event) => {
        if (!mountedRef.current || eventSourceRef.current !== source) return;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse((raw as MessageEvent<string>).data);
        } catch {
          return;
        }
        const event = parseInteractiveTerminalEvent(parsedJson);
        if (event === null || event.type !== 'state' || event.terminalId !== terminalId) return;
        if (event.sequence <= connectionLastSeqRef.current) return;
        connectionLastSeqRef.current = event.sequence;
        applySnapshotInternal(event.snapshot, 'sse_state', false);
      };

      const onLeaseMessage = (raw: Event) => {
        if (!mountedRef.current || eventSourceRef.current !== source) return;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse((raw as MessageEvent<string>).data);
        } catch {
          return;
        }
        const event = parseInteractiveTerminalEvent(parsedJson);
        if (event === null || event.type !== 'lease' || event.terminalId !== terminalId) return;
        if (event.sequence <= connectionLastSeqRef.current) return;
        connectionLastSeqRef.current = event.sequence;

        const current = snapshotRef.current;
        if (current === null) return;
        if (
          event.generation !== generationRef.current ||
          event.leaseVersion < leaseVersionRef.current
        ) {
          return;
        }

        leaseVersionRef.current = event.leaseVersion;
        lastSseLeaseVersionRef.current = Math.max(
          lastSseLeaseVersionRef.current,
          event.leaseVersion
        );
        const updated: InteractiveTerminalSnapshot = {
          ...current,
          control: current.state === 'live' ? event.control : null
        };
        snapshotRef.current = updated;
        setSnapshot(updated);

        const wasController = isControllerRef.current;
        const nowController = updated.state === 'live' && updated.control?.viewerId === viewerId;
        isControllerRef.current = nowController;
        if (wasController && !nowController) {
          onLoseControlRef.current?.();
        }
      };

      const onOutputMessage = (raw: Event) => {
        if (!mountedRef.current || eventSourceRef.current !== source) return;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse((raw as MessageEvent<string>).data);
        } catch {
          return;
        }
        const event = parseInteractiveTerminalEvent(parsedJson);
        if (event === null || event.type !== 'output' || event.terminalId !== terminalId) return;
        if (event.sequence <= connectionLastSeqRef.current) return;
        connectionLastSeqRef.current = event.sequence;
        if (event.generation !== generationRef.current) return;
        if (snapshotRef.current?.state !== 'live') return;
        scheduleScreenRefresh();
      };

      source.addEventListener('snapshot', onSnapshotMessage);
      source.addEventListener('state', onStateMessage);
      source.addEventListener('lease', onLeaseMessage);
      source.addEventListener('output', onOutputMessage);

      source.onerror = () => {
        if (!mountedRef.current || eventSourceRef.current !== source) return;
        if (snapshotRef.current?.state === 'closed') {
          stopStream('closed');
          return;
        }
        expectingSnapshotRef.current = true;
        if (source.readyState === EventSource.CLOSED) {
          eventSourceRef.current = null;
          void probeAfterClosedStream();
        } else {
          setStreamState('reconnecting');
        }
      };
    };

    const onPageHide = () => {
      const current = snapshotRef.current;
      if (
        current !== null &&
        current.state === 'live' &&
        current.control !== null &&
        current.control.viewerId === viewerId
      ) {
        releaseInteractiveTerminalControlKeepalive(terminalId, {
          viewerId,
          leaseId: current.control.leaseId,
          generation: current.generation
        });
      }
    };

    window.addEventListener('pagehide', onPageHide);
    openEventStream();

    return () => {
      mountedRef.current = false;
      window.removeEventListener('pagehide', onPageHide);
      cancelScreenRefresh();
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (reconnectProbeAbortRef.current !== null) {
        reconnectProbeAbortRef.current.abort();
        reconnectProbeAbortRef.current = null;
      }
      if (eventSourceRef.current !== null) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, [
    applySnapshotInternal,
    cancelScreenRefresh,
    connectEpoch,
    scheduleScreenRefresh,
    stopStream,
    terminalId,
    viewerId
  ]);

  const isController =
    snapshot !== null &&
    snapshot.state === 'live' &&
    snapshot.control !== null &&
    snapshot.control.viewerId === viewerId;

  return {
    snapshot,
    screen,
    loading,
    notFound,
    loadError,
    streamState,
    isController,
    applyAuthoritativeSnapshot,
    refreshSnapshot,
    scheduleScreenRefresh,
    reconnectNow
  };
}
