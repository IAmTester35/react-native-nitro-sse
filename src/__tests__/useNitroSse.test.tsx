import React from 'react';
import { NitroModules } from 'react-native-nitro-modules';
import {
  createUseNitroSse,
  safeSerializeConfig,
  type UseNitroSseOptions,
  type UseNitroSseReturn,
} from '../useNitroSse';
import { createNitroSse } from '../createNitroSse.native';
import type { SseMessageEvent } from '../SseInterface';

jest.mock('react-native-nitro-modules', () => {
  return {
    NitroModules: {
      createHybridObject: jest.fn(),
    },
  };
});

const TEST_URL = 'http://localhost:33333/events';
const useNitroSse = createUseNitroSse(createNitroSse);

describe('useNitroSse Hook Tests', () => {
  let mockNative: any;
  let nativeCallback: any;

  // React hook test mock harness
  let effects: Array<{ idx: number; effect: () => (() => void) | void }> = [];
  let cleanupsMap: Map<number, (() => void) | void> = new Map();
  let prevDepsMap: Map<number, React.DependencyList | undefined> = new Map();
  let stateMap: Map<number, any> = new Map();
  let stateIndex = 0;
  let refMap: Map<number, { current: any }> = new Map();
  let refIndex = 0;
  let effectIndex = 0;
  let callbackMap: Map<
    number,
    { fn: any; deps: React.DependencyList | undefined }
  > = new Map();
  let callbackIndex = 0;

  function useHookHarness(options: UseNitroSseOptions): UseNitroSseReturn {
    stateIndex = 0;
    refIndex = 0;
    effectIndex = 0;
    callbackIndex = 0;
    return useNitroSse(options);
  }

  beforeEach(() => {
    jest.clearAllMocks();

    effects = [];
    cleanupsMap.clear();
    prevDepsMap.clear();
    stateMap.clear();
    stateIndex = 0;
    refMap.clear();
    refIndex = 0;
    effectIndex = 0;
    callbackMap.clear();
    callbackIndex = 0;

    mockNative = {
      setup: jest.fn().mockImplementation((_config, cb) => {
        nativeCallback = cb;
      }),
      start: jest.fn(),
      stop: jest.fn(),
      setHeaders: jest.fn(),
      setHeartbeatEventsEnabled: jest.fn(),
      acknowledgeBatch: jest.fn(),
      setLastProcessedId: jest.fn(),
      getStats: jest.fn().mockReturnValue({
        totalBytesReceived: 1024,
        reconnectCount: 2,
      }),
      getState: jest.fn().mockReturnValue('open'),
      flush: jest.fn(),
      restart: jest.fn(),
      dispose: jest.fn(),
    };

    (NitroModules.createHybridObject as jest.Mock).mockReturnValue(mockNative);

    jest.spyOn(React, 'useRef').mockImplementation((initialValue) => {
      const idx = refIndex++;
      if (!refMap.has(idx)) {
        refMap.set(idx, { current: initialValue });
      }
      return refMap.get(idx)!;
    });

    (jest.spyOn(React, 'useState') as any).mockImplementation(
      (initialValue: any) => {
        const idx = stateIndex++;
        if (!stateMap.has(idx)) {
          stateMap.set(
            idx,
            typeof initialValue === 'function' ? initialValue() : initialValue
          );
        }
        const setState = (newValue: any) => {
          stateMap.set(
            idx,
            typeof newValue === 'function'
              ? newValue(stateMap.get(idx))
              : newValue
          );
        };
        return [stateMap.get(idx), setState];
      }
    );

    jest.spyOn(React, 'useEffect').mockImplementation((effect, deps) => {
      const idx = effectIndex++;
      const prevDeps = prevDepsMap.get(idx);
      const hasChanged =
        !prevDeps ||
        !deps ||
        deps.some((dep, i) => !Object.is(dep, prevDeps[i]));

      if (hasChanged) {
        prevDepsMap.set(idx, deps);
        effects.push({ idx, effect });
      }
    });

    jest.spyOn(React, 'useCallback').mockImplementation((fn, deps) => {
      const idx = callbackIndex++;
      const prev = callbackMap.get(idx);
      const hasChanged =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.some((dep, i) => !Object.is(dep, prev.deps![i]));

      if (hasChanged) {
        callbackMap.set(idx, { fn, deps });
        return fn;
      }
      return prev.fn;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function flushEffects() {
    const currentEffects = [...effects];
    effects = [];
    for (const { idx, effect } of currentEffects) {
      const oldCleanup = cleanupsMap.get(idx);
      if (typeof oldCleanup === 'function') {
        oldCleanup();
        cleanupsMap.delete(idx);
      }
      const cleanup = effect();
      if (cleanup) cleanupsMap.set(idx, cleanup);
    }
  }

  function unmount() {
    for (const cleanup of cleanupsMap.values()) {
      if (typeof cleanup === 'function') cleanup();
    }
    cleanupsMap.clear();
  }

  it('should not instantiate native client during render phase and initialize after mount', () => {
    // 1. Initial render before effects run (render phase)
    const initialResult = useHookHarness({
      url: TEST_URL,
    });

    // In render phase, client MUST NOT be instantiated to prevent native thread/memory leaks
    expect(initialResult.client).toBeNull();
    expect(initialResult.state).toBe('idle');
    expect(NitroModules.createHybridObject).not.toHaveBeenCalled();

    // 2. Commit phase (effects flushed)
    flushEffects();

    expect(NitroModules.createHybridObject).toHaveBeenCalledTimes(1);
    expect(mockNative.setup).toHaveBeenCalledTimes(1);

    // 3. Component re-rendered after commit phase
    const mountedResult = useHookHarness({
      url: TEST_URL,
    });
    expect(mountedResult.client).not.toBeNull();
    expect(mountedResult.state).toBe('open');
  });

  it('should initialize, setup, start, and support all manual helper methods', () => {
    const onMessage = jest.fn();
    const onError = jest.fn();

    const hookResult = useHookHarness({
      url: TEST_URL,
      onMessage,
      onError,
    });

    flushEffects();

    expect(mockNative.setup).toHaveBeenCalledWith(
      expect.objectContaining({ url: TEST_URL }),
      expect.any(Function)
    );
    expect(mockNative.start).toHaveBeenCalled();

    // Trigger message event
    nativeCallback([
      {
        type: 'message',
        data: 'hello world',
      },
    ]);
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ data: 'hello world' })
    );

    // Call helpers
    hookResult.stop();
    expect(mockNative.stop).toHaveBeenCalled();

    hookResult.restart();
    expect(mockNative.restart).toHaveBeenCalled();

    hookResult.flush();
    expect(mockNative.flush).toHaveBeenCalled();

    hookResult.setHeaders({ Authorization: 'Bearer token123' });
    expect(mockNative.setHeaders).toHaveBeenCalledWith({
      Authorization: 'Bearer token123',
    });

    hookResult.setLastProcessedId('evt-999');
    expect(mockNative.setLastProcessedId).toHaveBeenCalledWith('evt-999');

    const stats = hookResult.getStats();
    expect(stats).toEqual({
      totalBytesReceived: 1024,
      reconnectCount: 2,
    });

    // Trigger cleanup (simulate unmount)
    unmount();
    expect(mockNative.dispose).toHaveBeenCalled();
  });

  it('should preserve and invoke onBeforeRequest callback properly', async () => {
    const onBeforeRequest = jest
      .fn()
      .mockResolvedValue({ Authorization: 'Bearer token' });

    useHookHarness({
      url: TEST_URL,
      onBeforeRequest,
    });

    flushEffects();

    const setupCall = mockNative.setup.mock.calls[0];
    const passedInterceptor = setupCall[2];

    expect(typeof passedInterceptor).toBe('function');
    const headers = await passedInterceptor();
    expect(onBeforeRequest).toHaveBeenCalledTimes(1);
    expect(headers).toEqual({ Authorization: 'Bearer token' });
  });

  it('should reconfigure native setup when onBeforeRequest transitions from undefined to defined', async () => {
    // Mount without interceptor
    useHookHarness({
      url: TEST_URL,
    });
    flushEffects();

    expect(mockNative.setup).toHaveBeenCalledTimes(1);
    const initialInterceptor = mockNative.setup.mock.calls[0][2];
    expect(initialInterceptor).toBeUndefined();

    // Re-render when auth token is available and interceptor is provided
    const onBeforeRequest = jest
      .fn()
      .mockResolvedValue({ Authorization: 'Bearer auth-token' });

    useHookHarness({
      url: TEST_URL,
      onBeforeRequest,
    });
    flushEffects();

    expect(mockNative.setup).toHaveBeenCalledTimes(2);
    const updatedInterceptor = mockNative.setup.mock.calls[1][2];
    expect(typeof updatedInterceptor).toBe('function');
    const headers = await updatedInterceptor();
    expect(headers).toEqual({ Authorization: 'Bearer auth-token' });
  });

  it('should differentiate custom events from default message events and prevent duplicate dispatch', () => {
    const onMessage = jest.fn();
    const onMessageCustom = jest.fn();
    const onCustomEvent = jest.fn();

    useHookHarness({
      url: TEST_URL,
      onMessage,
      events: {
        message: onMessageCustom,
        custom: onCustomEvent,
      },
    });

    flushEffects();

    // Default message event on iOS: event is "message" and type is "message"
    nativeCallback([
      { type: 'message', event: 'message', data: 'standard message' },
      { type: 'message', event: 'custom', data: 'custom message' },
    ]);

    // onMessage receives the default message only
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ data: 'standard message' })
    );
    // events.message MUST NOT be triggered for default event
    expect(onMessageCustom).not.toHaveBeenCalled();
    // events.custom MUST be triggered for custom event
    expect(onCustomEvent).toHaveBeenCalledTimes(1);
    expect(onCustomEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'custom', data: 'custom message' })
    );
  });

  it('should support strongly-typed parsedData for custom events via generic parameter', () => {
    interface WeatherEvents {
      lightning: { voltage: number; strikePoint: string };
      storm: { windSpeed: number };
    }

    let capturedLightning:
      | SseMessageEvent<WeatherEvents['lightning']>
      | undefined;
    let capturedStorm: SseMessageEvent<WeatherEvents['storm']> | undefined;

    useNitroSse<WeatherEvents>({
      url: TEST_URL,
      autoParseJSON: true,
      events: {
        lightning: (e) => {
          capturedLightning = e;
        },
        storm: (e) => {
          capturedStorm = e;
        },
      },
    });

    flushEffects();

    nativeCallback([
      {
        type: 'message',
        event: 'lightning',
        data: '{"voltage":100000,"strikePoint":"tower"}',
      },
      {
        type: 'message',
        event: 'storm',
        data: '{"windSpeed":85}',
      },
    ]);

    expect(capturedLightning).toBeDefined();
    expect(capturedLightning?.parsedData?.voltage).toBe(100000);
    expect(capturedLightning?.parsedData?.strikePoint).toBe('tower');

    expect(capturedStorm).toBeDefined();
    expect(capturedStorm?.parsedData?.windSpeed).toBe(85);
  });

  it('should not call setState on unmount cleanup to avoid flicker and unmounted updates', () => {
    useHookHarness({
      url: TEST_URL,
    });
    flushEffects();

    const stateSetter = jest.fn();
    (jest.spyOn(React, 'useState') as any).mockImplementation(() => [
      'open',
      stateSetter,
    ]);

    unmount();
    expect(mockNative.dispose).toHaveBeenCalled();
    expect(stateSetter).not.toHaveBeenCalled();
  });

  it('toggling onHeartbeat switches forwarding without recreating the client', () => {
    const onHeartbeat = jest.fn();
    const useRender = (options: Partial<UseNitroSseOptions> = {}) => {
      useHookHarness({ url: TEST_URL, ...options });
      flushEffects();
    };

    useRender();
    useRender();
    expect(mockNative.setHeartbeatEventsEnabled).not.toHaveBeenCalled();

    useRender({ onHeartbeat });
    expect(mockNative.setHeartbeatEventsEnabled.mock.calls).toEqual([[true]]);
    nativeCallback([{ type: 'heartbeat', message: 'ping' }]);
    expect(onHeartbeat).toHaveBeenCalledTimes(1);

    useRender();
    expect(mockNative.setHeartbeatEventsEnabled.mock.calls).toEqual([
      [true],
      [false],
    ]);
    expect(NitroModules.createHybridObject).toHaveBeenCalledTimes(1);
  });

  it('re-enables forwarding on a re-created client', () => {
    const onHeartbeat = jest.fn();
    const useRender = (url: string, handler: (() => void) | undefined) => {
      useHookHarness({ url, onHeartbeat: handler });
      flushEffects();
    };
    useRender(TEST_URL, onHeartbeat);
    useRender(TEST_URL, onHeartbeat);

    const nextNative = {
      ...mockNative,
      start: jest.fn(),
      setHeartbeatEventsEnabled: jest.fn(),
      acknowledgeBatch: jest.fn(),
    };
    (NitroModules.createHybridObject as jest.Mock).mockReturnValue(nextNative);
    mockNative.setHeartbeatEventsEnabled.mockClear();

    useRender(`${TEST_URL}?v=2`, onHeartbeat);
    useRender(`${TEST_URL}?v=2`, onHeartbeat);

    expect(mockNative.setHeartbeatEventsEnabled).not.toHaveBeenCalled();
    expect(nextNative.setHeartbeatEventsEnabled.mock.calls).toEqual([[true]]);
    // Enabled before start(), so the first comments of the new session are not dropped.
    expect(
      nextNative.setHeartbeatEventsEnabled.mock.invocationCallOrder[0]!
    ).toBeLessThan(nextNative.start.mock.invocationCallOrder[0]!);
    useRender(`${TEST_URL}?v=2`, undefined);
    expect(nextNative.setHeartbeatEventsEnabled.mock.calls).toEqual([
      [true],
      [false],
    ]);
    unmount();
    expect(nextNative.setHeartbeatEventsEnabled.mock.calls).toEqual([
      [true],
      [false],
    ]);
  });

  it('disables forwarding when onHeartbeat is removed before the new client is published', () => {
    const useRender = (url: string, onHeartbeat?: () => void) => {
      useHookHarness({ url, onHeartbeat });
      flushEffects();
    };
    useRender(TEST_URL);
    useRender(TEST_URL);

    useRender(`${TEST_URL}?v=2`, jest.fn());
    useRender(`${TEST_URL}?v=2`);

    expect(mockNative.setHeartbeatEventsEnabled.mock.calls).toEqual([
      [true],
      [false],
    ]);
    unmount();
  });

  it('should respect autoStart = false', () => {
    useHookHarness({
      url: TEST_URL,
      autoStart: false,
    });

    flushEffects();

    expect(mockNative.setup).toHaveBeenCalled();
    expect(mockNative.start).not.toHaveBeenCalled();
  });

  it('should handle all event types (open, close, error, heartbeat, state, custom)', () => {
    const onOpen = jest.fn();
    const onClose = jest.fn();
    const onError = jest.fn();
    const onHeartbeat = jest.fn();
    const onStateChange = jest.fn();
    const onCustom = jest.fn();

    useHookHarness({
      url: TEST_URL,
      onOpen,
      onClose,
      onError,
      onHeartbeat,
      onStateChange,
      events: {
        custom_evt: onCustom,
      },
    });

    flushEffects();

    nativeCallback([
      { type: 'open' },
      { type: 'heartbeat' },
      { type: 'error', message: 'connection dropped' },
      { type: 'message', event: 'custom_evt', data: '{"count":10}' },
      { type: 'state', state: 'reconnecting' },
      { type: 'close' },
    ]);

    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'open' })
    );
    expect(onHeartbeat).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'heartbeat' })
    );
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'connection dropped' })
    );
    expect(onCustom).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'custom_evt' })
    );
    expect(onStateChange).toHaveBeenCalledWith('reconnecting', undefined);
    expect(onClose).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'close' })
    );
  });

  it('should handle native module creation failure gracefully without throwing', () => {
    const onError = jest.fn();
    const onStateChange = jest.fn();

    (NitroModules.createHybridObject as jest.Mock).mockImplementation(() => {
      throw new Error('Native module not found');
    });

    expect(() => {
      useHookHarness({
        url: TEST_URL,
        onError,
        onStateChange,
      });
      flushEffects();
    }).not.toThrow();

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        message: expect.stringContaining('Native module not found'),
        reason: 'invalid_config',
      })
    );
    expect(onStateChange).toHaveBeenCalledWith('failed', 'invalid_config');

    const mounted = useHookHarness({
      url: TEST_URL,
      onError,
      onStateChange,
    });
    expect(mounted.state).toBe('failed');
    expect(mounted.client).toBeNull();
  });

  it('should handle client.setup failure gracefully and transition to failed state', () => {
    const onError = jest.fn();
    const onStateChange = jest.fn();

    mockNative.setup.mockImplementation(() => {
      throw new Error('Invalid URL format');
    });

    expect(() => {
      useHookHarness({
        url: 'invalid-url',
        onError,
        onStateChange,
      });
      flushEffects();
    }).not.toThrow();

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        message: expect.stringContaining('Invalid URL format'),
        reason: 'invalid_config',
      })
    );
    expect(onStateChange).toHaveBeenCalledWith('failed', 'invalid_config');

    const mounted = useHookHarness({
      url: 'invalid-url',
      onError,
      onStateChange,
    });
    expect(mounted.state).toBe('failed');
    expect(mounted.client).toBeNull();
  });

  it('reports client creation failure as invalid_config', () => {
    const expected = {
      type: 'error',
      message: expect.any(String),
      reason: 'invalid_config',
    };

    // NitroSseValidationError
    const onInvalidOptions = jest.fn();
    const onInvalidOptionsState = jest.fn();
    const invalidOptions = {
      url: 'ws://localhost:33333',
      onError: onInvalidOptions,
      onStateChange: onInvalidOptionsState,
    };
    useHookHarness(invalidOptions);
    flushEffects();
    expect(onInvalidOptions.mock.calls).toEqual([[expected]]);
    expect(onInvalidOptions.mock.calls[0][0]).not.toHaveProperty('statusCode');
    expect(onInvalidOptionsState.mock.calls).toEqual([
      ['failed', 'invalid_config'],
    ]);
    expect(useHookHarness(invalidOptions)).toMatchObject({
      state: 'failed',
      reason: 'invalid_config',
    });

    // A successful re-creation clears the reason, whether or not it starts
    const fixedOptions = { url: TEST_URL, autoStart: false };
    mockNative.getState.mockReturnValue('idle');
    useHookHarness(fixedOptions);
    flushEffects();
    const recovered = useHookHarness(fixedOptions);
    expect(recovered.client).not.toBeNull();
    expect(recovered.state).toBe('idle');
    expect(recovered.reason).toBeUndefined();

    // NitroSseModuleNotFoundError
    (NitroModules.createHybridObject as jest.Mock).mockImplementation(() => {
      throw new Error('Native module not found');
    });
    const onMissingModule = jest.fn();
    const onMissingModuleState = jest.fn();
    const missingModuleOptions = {
      url: TEST_URL,
      onError: onMissingModule,
      onStateChange: onMissingModuleState,
    };
    useHookHarness(missingModuleOptions);
    flushEffects();
    expect(onMissingModule.mock.calls).toEqual([[expected]]);
    expect(onMissingModule.mock.calls[0][0]).not.toHaveProperty('statusCode');
    expect(onMissingModuleState.mock.calls).toEqual([
      ['failed', 'invalid_config'],
    ]);
    expect(useHookHarness(missingModuleOptions)).toMatchObject({
      state: 'failed',
      reason: 'invalid_config',
    });
  });

  it('should safely return empty headers object when onBeforeRequest resolves to undefined or null', async () => {
    const onBeforeRequest = jest.fn().mockResolvedValue(undefined);

    useHookHarness({
      url: TEST_URL,
      onBeforeRequest,
    });

    flushEffects();

    const setupCall = mockNative.setup.mock.calls[0];
    const passedInterceptor = setupCall[2];
    expect(typeof passedInterceptor).toBe('function');

    const headers = await passedInterceptor();
    expect(headers).toEqual({});
  });

  it('should reset client and state when client creation fails on config update', () => {
    // 1. Mount successfully
    useHookHarness({
      url: TEST_URL,
    });
    flushEffects();
    const mountedSuccess = useHookHarness({
      url: TEST_URL,
    });
    expect(mountedSuccess.client).not.toBeNull();
    expect(mountedSuccess.state).toBe('open');

    // 2. Next creation throws on URL update
    (NitroModules.createHybridObject as jest.Mock).mockImplementation(() => {
      throw new Error('Native crash on second init');
    });

    useHookHarness({
      url: `${TEST_URL}-updated`,
    });
    flushEffects();

    const mountedFail = useHookHarness({
      url: `${TEST_URL}-updated`,
    });
    expect(mountedFail.client).toBeNull();
    expect(mountedFail.state).toBe('failed');
  });
  it('should not recreate the native client when re-rendered with equivalent options', () => {
    const options = {
      url: TEST_URL,
    };

    const firstResult = useHookHarness(options);
    expect(firstResult.client).toBeNull();

    flushEffects();

    expect(NitroModules.createHybridObject).toHaveBeenCalledTimes(1);
    expect(mockNative.setup).toHaveBeenCalledTimes(1);

    const secondResult = useHookHarness(options);

    expect(secondResult.client).not.toBeNull();
    expect((secondResult.client as any)?._driver?._native).toBe(mockNative);
    expect(NitroModules.createHybridObject).toHaveBeenCalledTimes(1);
    expect(mockNative.setup).toHaveBeenCalledTimes(1);
  });

  it('should preserve event ordering when native emits multiple events in one callback', () => {
    const receivedEvents: string[] = [];

    const onOpen = jest.fn(() => {
      receivedEvents.push('open');
    });

    const onHeartbeat = jest.fn(() => {
      receivedEvents.push('heartbeat');
    });

    const onError = jest.fn(() => {
      receivedEvents.push('error');
    });

    const onClose = jest.fn(() => {
      receivedEvents.push('close');
    });

    useHookHarness({
      url: TEST_URL,
      onOpen,
      onHeartbeat,
      onError,
      onClose,
    });

    flushEffects();

    nativeCallback([
      { type: 'open' },
      { type: 'heartbeat' },
      { type: 'error', message: 'temporary failure' },
      { type: 'close' },
    ]);

    expect(receivedEvents).toEqual(['open', 'heartbeat', 'error', 'close']);
  });

  it('should process events emitted across multiple native callbacks', () => {
    const onMessage = jest.fn();
    const onHeartbeat = jest.fn();

    useHookHarness({
      url: TEST_URL,
      onMessage,
      onHeartbeat,
    });

    flushEffects();

    nativeCallback([
      {
        type: 'message',
        data: 'first',
      },
    ]);

    nativeCallback([
      {
        type: 'message',
        data: 'second',
      },
      {
        type: 'heartbeat',
      },
    ]);

    expect(onMessage).toHaveBeenCalledTimes(2);
    expect(onMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: 'first',
      })
    );
    expect(onMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: 'second',
      })
    );
    expect(onHeartbeat).toHaveBeenCalledTimes(1);
  });

  it('ignores whitespace around an event name when routing to events handlers', () => {
    const onPrice = jest.fn();
    const onPadded = jest.fn();
    const onMessage = jest.fn();

    useHookHarness({
      url: TEST_URL,
      onMessage,
      events: { 'price': onPrice, ' padded ': onPadded },
    });
    flushEffects();

    nativeCallback([
      { type: 'message', event: 'price ', data: '1' },
      // A key written exactly like the server's name still matches
      { type: 'message', event: ' padded ', data: '2' },
      // Only whitespace: the default event
      { type: 'message', event: ' ', data: '3' },
    ]);

    expect(onPrice).toHaveBeenCalledTimes(1);
    expect(onPrice).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'price ', data: '1' })
    );
    expect(onPadded).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ data: '3' })
    );
  });

  it('should dispatch each custom event to its matching handler', () => {
    const onFirst = jest.fn();
    const onSecond = jest.fn();

    useHookHarness({
      url: TEST_URL,
      events: {
        first: onFirst,
        second: onSecond,
      },
    });

    flushEffects();

    nativeCallback([
      {
        type: 'message',
        event: 'first',
        data: 'first payload',
      },
      {
        type: 'message',
        event: 'second',
        data: 'second payload',
      },
    ]);

    expect(onFirst).toHaveBeenCalledTimes(1);
    expect(onFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'first',
        data: 'first payload',
      })
    );

    expect(onSecond).toHaveBeenCalledTimes(1);
    expect(onSecond).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'second',
        data: 'second payload',
      })
    );
  });

  it('should not dispatch a custom event to another custom event handler', () => {
    const onFirst = jest.fn();
    const onSecond = jest.fn();

    useHookHarness({
      url: TEST_URL,
      events: {
        first: onFirst,
        second: onSecond,
      },
    });

    flushEffects();

    nativeCallback([
      {
        type: 'message',
        event: 'first',
        data: 'only first',
      },
    ]);

    expect(onFirst).toHaveBeenCalledTimes(1);
    expect(onSecond).not.toHaveBeenCalled();
  });

  it('should continue processing the remaining events when one event is emitted alongside others', () => {
    const onOpen = jest.fn();
    const onMessage = jest.fn();
    const onClose = jest.fn();

    useHookHarness({
      url: TEST_URL,
      onOpen,
      onMessage,
      onClose,
    });

    flushEffects();

    nativeCallback([
      { type: 'open' },
      {
        type: 'message',
        data: 'payload',
      },
      { type: 'close' },
    ]);

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('should not invoke optional callbacks that were not provided', () => {
    useHookHarness({
      url: TEST_URL,
    });

    flushEffects();

    expect(() => {
      nativeCallback([
        { type: 'open' },
        { type: 'heartbeat' },
        {
          type: 'message',
          data: 'hello',
        },
        {
          type: 'error',
          message: 'failure',
        },
        {
          type: 'state',
          state: 'reconnecting',
        },
        { type: 'close' },
      ]);
    }).not.toThrow();
  });

  it('should dispose the native client when unmounted after manual stop', () => {
    useHookHarness({
      url: TEST_URL,
    });

    flushEffects();

    expect(mockNative.start).toHaveBeenCalledTimes(1);

    const result = useHookHarness({
      url: TEST_URL,
    });

    mockNative.stop.mockClear();
    result.stop();

    expect(mockNative.stop).toHaveBeenCalledTimes(1);

    unmount();

    expect(mockNative.dispose).toHaveBeenCalledTimes(1);
  });

  it('should dispose the native client only once for a single mount', () => {
    useHookHarness({
      url: TEST_URL,
    });

    flushEffects();

    unmount();
    unmount();

    expect(mockNative.dispose).toHaveBeenCalledTimes(1);
  });

  it('should expose the same native client instance after initialization', () => {
    const beforeMount = useHookHarness({
      url: TEST_URL,
    });

    expect(beforeMount.client).toBeNull();

    flushEffects();

    const afterMount = useHookHarness({
      url: TEST_URL,
    });

    expect(afterMount.client).not.toBeNull();
    expect((afterMount.client as any)?._driver?._native).toBe(mockNative);
  });

  it('should forward different header values exactly as provided', () => {
    useHookHarness({
      url: TEST_URL,
    });

    flushEffects();

    const headers = {
      'Authorization': 'Bearer abc',
      'X-Custom-Header': 'custom-value',
      'X-Request-ID': 'request-123',
    };

    const result = useHookHarness({
      url: TEST_URL,
    });

    result.setHeaders(headers);

    expect(mockNative.setHeaders).toHaveBeenCalledTimes(1);
    expect(mockNative.setHeaders).toHaveBeenCalledWith(headers);
  });

  it('should forward different last processed ids exactly as provided', () => {
    useHookHarness({
      url: TEST_URL,
    });

    flushEffects();

    const result = useHookHarness({
      url: TEST_URL,
    });

    result.setLastProcessedId('12345');

    result.setLastProcessedId('67890');

    expect(mockNative.setLastProcessedId).toHaveBeenCalledTimes(2);
    expect(mockNative.setLastProcessedId).toHaveBeenNthCalledWith(1, '12345');
    expect(mockNative.setLastProcessedId).toHaveBeenNthCalledWith(2, '67890');
  });

  it('should return the native stats without modifying them', () => {
    const expectedStats = {
      totalBytesReceived: 999999,
      reconnectCount: 42,
    };

    mockNative.getStats.mockReturnValue(expectedStats);

    useHookHarness({
      url: TEST_URL,
    });

    flushEffects();

    const result = useHookHarness({
      url: TEST_URL,
    });

    expect(result.getStats()).toBe(expectedStats);
    expect(mockNative.getStats).toHaveBeenCalledTimes(1);
  });

  it('should reflect the native connection state through the hook return value after initialization', () => {
    mockNative.getState.mockReturnValue('closed');

    useHookHarness({
      url: TEST_URL,
    });

    flushEffects();

    const result = useHookHarness({
      url: TEST_URL,
    });

    expect(result.state).toBe('closed');
  });

  it('should report failed state when native client creation throws and remain usable after the failure', () => {
    const nativeError = new Error('creation failed');

    (NitroModules.createHybridObject as jest.Mock).mockImplementation(() => {
      throw nativeError;
    });

    const onError = jest.fn();
    const onStateChange = jest.fn();

    const options = {
      url: TEST_URL,
      onError,
      onStateChange,
    };

    useHookHarness(options);

    flushEffects();

    const result = useHookHarness(options);

    expect(result.client).toBeNull();
    expect(result.state).toBe('failed');

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onStateChange).toHaveBeenCalledWith('failed', 'invalid_config');

    expect(() => {
      result.stop();
      result.restart();
      result.flush();
      result.setHeaders({ Authorization: 'Bearer token' });
      result.setLastProcessedId('123');
      result.getStats();
    }).not.toThrow();
  });

  it('should synchronize callbacksRef without re-running client setup effect and invoke latest callback', () => {
    const onMessageV1 = jest.fn();
    const onMessageV2 = jest.fn();

    // 1. First render with initial callback
    useHookHarness({
      url: TEST_URL,
      onMessage: onMessageV1,
    });
    flushEffects();

    expect(NitroModules.createHybridObject).toHaveBeenCalledTimes(1);
    expect(mockNative.setup).toHaveBeenCalledTimes(1);

    // 2. Re-render with new callback reference (same URL and config)
    useHookHarness({
      url: TEST_URL,
      onMessage: onMessageV2,
    });
    flushEffects();

    // Setup must NOT be called again (client preserved)
    expect(NitroModules.createHybridObject).toHaveBeenCalledTimes(1);
    expect(mockNative.setup).toHaveBeenCalledTimes(1);

    // 3. Dispatch native event -> must invoke the updated handler via callbacksRef
    nativeCallback([
      {
        type: 'message',
        data: 'synced-via-ref',
      },
    ]);

    expect(onMessageV1).not.toHaveBeenCalled();
    expect(onMessageV2).toHaveBeenCalledTimes(1);
    expect(onMessageV2).toHaveBeenCalledWith(
      expect.objectContaining({ data: 'synced-via-ref' })
    );
  });

  it('changing onBatch identity does not recreate the client', () => {
    const onBatchV1 = jest.fn();
    const onBatchV2 = jest.fn();

    useHookHarness({ url: TEST_URL, onBatch: onBatchV1 });
    flushEffects();
    expect(NitroModules.createHybridObject).toHaveBeenCalledTimes(1);

    const firstBatch = [{ type: 'message', data: 'before-rerender' }];
    nativeCallback(firstBatch);
    expect(onBatchV1).toHaveBeenCalledTimes(1);

    useHookHarness({ url: TEST_URL, onBatch: onBatchV2 });
    flushEffects();
    expect(NitroModules.createHybridObject).toHaveBeenCalledTimes(1);

    const nextBatch = [{ type: 'message', data: 'after-rerender' }];
    nativeCallback(nextBatch);
    expect(onBatchV2).toHaveBeenCalledTimes(1);
    expect(onBatchV2).toHaveBeenCalledWith(nextBatch);
    expect(onBatchV1).toHaveBeenCalledTimes(1);
  });

  it('should not mutate headersRef, restConfigRef, or hasValidUrlRef during render phase', () => {
    useHookHarness({
      url: TEST_URL,
      headers: { Authorization: 'Bearer v1' },
      batchingIntervalMs: 1000,
    });
    flushEffects();

    const headersRef = refMap.get(1);
    const restConfigRef = refMap.get(2);
    const hasValidUrlRef = refMap.get(3);

    expect(headersRef?.current).toEqual({ Authorization: 'Bearer v1' });
    expect(restConfigRef?.current.batchingIntervalMs).toBe(1000);
    expect(hasValidUrlRef?.current).toBe(true);

    // Re-render (render phase, before flushEffects)
    useHookHarness({
      url: '   ',
      headers: { Authorization: 'Bearer v2' },
      batchingIntervalMs: 2000,
    });

    // During render phase, refs must not be mutated yet
    expect(headersRef?.current).toEqual({ Authorization: 'Bearer v1' });
    expect(restConfigRef?.current.batchingIntervalMs).toBe(1000);
    expect(hasValidUrlRef?.current).toBe(true);

    // After commit phase
    flushEffects();
    expect(headersRef?.current).toEqual({ Authorization: 'Bearer v2' });
    expect(restConfigRef?.current.batchingIntervalMs).toBe(2000);
    expect(hasValidUrlRef?.current).toBe(false);
  });

  it('should ignore all native events arriving after unmount via internal disposed guard', () => {
    const onMessage = jest.fn();
    const onError = jest.fn();
    const onOpen = jest.fn();
    const onClose = jest.fn();
    const onHeartbeat = jest.fn();
    const onStateChange = jest.fn();

    useHookHarness({
      url: TEST_URL,
      onMessage,
      onError,
      onOpen,
      onClose,
      onHeartbeat,
      onStateChange,
    });
    flushEffects();

    onOpen.mockClear();
    onStateChange.mockClear();

    // Trigger cleanup (simulate unmount, disposed = true)
    unmount();

    // Simulate late events dispatched by native background threads
    expect(() => {
      nativeCallback([
        { type: 'open' },
        { type: 'message', data: 'stale message' },
        { type: 'heartbeat' },
        { type: 'state', state: 'open' },
        { type: 'error', message: 'stale error' },
        { type: 'close' },
      ]);
    }).not.toThrow();

    expect(onOpen).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
    expect(onHeartbeat).not.toHaveBeenCalled();
    expect(onStateChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('should delegate onBeforeRequest through callbacksRef to invoke updated interceptor implementation', async () => {
    const interceptorV1 = jest
      .fn()
      .mockResolvedValue({ Authorization: 'Bearer token-1' });
    const interceptorV2 = jest
      .fn()
      .mockResolvedValue({ Authorization: 'Bearer token-2' });

    useHookHarness({
      url: TEST_URL,
      onBeforeRequest: interceptorV1,
    });
    flushEffects();

    expect(mockNative.setup).toHaveBeenCalledTimes(1);
    const registeredInterceptor = mockNative.setup.mock.calls[0][2];
    expect(typeof registeredInterceptor).toBe('function');

    // Re-render with new interceptor function (hasBeforeRequest is true -> no re-setup)
    useHookHarness({
      url: TEST_URL,
      onBeforeRequest: interceptorV2,
    });
    flushEffects();

    expect(mockNative.setup).toHaveBeenCalledTimes(1);

    // Call registered native wrapper -> should resolve with interceptorV2's return value
    const headers = await registeredInterceptor();
    expect(interceptorV1).not.toHaveBeenCalled();
    expect(interceptorV2).toHaveBeenCalledTimes(1);
    expect(headers).toEqual({ Authorization: 'Bearer token-2' });
  });

  it('should maintain stable function references for all imperative methods across re-renders', () => {
    const firstRender = useHookHarness({
      url: TEST_URL,
      onMessage: () => {},
    });
    flushEffects();

    const secondRender = useHookHarness({
      url: TEST_URL,
      onMessage: () => {},
    });
    flushEffects();

    expect(secondRender.start).toBe(firstRender.start);
    expect(secondRender.stop).toBe(firstRender.stop);
    expect(secondRender.restart).toBe(firstRender.restart);
    expect(secondRender.flush).toBe(firstRender.flush);
    expect(secondRender.setHeaders).toBe(firstRender.setHeaders);
    expect(secondRender.setLastProcessedId).toBe(
      firstRender.setLastProcessedId
    );
    expect(secondRender.getStats).toBe(firstRender.getStats);
  });

  it('should dynamically dispatch custom events to updated handlers via callbacksRef', () => {
    const customV1 = jest.fn();
    const customV2 = jest.fn();

    useHookHarness({
      url: TEST_URL,
      events: {
        priceUpdate: customV1,
      },
    });
    flushEffects();

    useHookHarness({
      url: TEST_URL,
      events: {
        priceUpdate: customV2,
      },
    });
    flushEffects();

    expect(mockNative.setup).toHaveBeenCalledTimes(1);

    nativeCallback([
      { type: 'message', event: 'priceUpdate', data: 'BTC: 60000' },
    ]);

    expect(customV1).not.toHaveBeenCalled();
    expect(customV2).toHaveBeenCalledTimes(1);
    expect(customV2).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'priceUpdate', data: 'BTC: 60000' })
    );
  });

  describe('Declarative Hook Defensive Hardening', () => {
    it('should handle circular references and BigInt in options without crashing React render phase', () => {
      const circularObj: any = { url: TEST_URL };
      circularObj.self = circularObj;
      circularObj.bigIntVal = BigInt(9007199254740991);

      let result: any;
      expect(() => {
        result = useHookHarness(circularObj);
      }).not.toThrow();

      expect(result).toBeDefined();
      expect(result.client).toBeNull();
      expect(result.isReady).toBe(false);

      expect(() => flushEffects()).not.toThrow();
      expect(mockNative.setup).toHaveBeenCalledTimes(1);
    });

    it('should produce identical fingerprint for objects with reordered keys avoiding unnecessary reconnection', () => {
      const optsA = {
        url: TEST_URL,
        batchingIntervalMs: 50,
        headers: { A: '1', B: '2' },
      };

      const optsB = {
        headers: { B: '2', A: '1' },
        batchingIntervalMs: 50,
        url: TEST_URL,
      };

      useHookHarness(optsA);
      flushEffects();
      expect(NitroModules.createHybridObject).toHaveBeenCalledTimes(1);
      const setHeadersCallsBefore = mockNative.setHeaders.mock.calls.length;

      useHookHarness(optsB);
      flushEffects();
      // Equivalent keys in different order must NOT trigger re-setup or recreate client
      expect(NitroModules.createHybridObject).toHaveBeenCalledTimes(1);
      // ...nor re-send the (equal) headers to native
      expect(mockNative.setHeaders).toHaveBeenCalledTimes(
        setHeadersCallsBefore
      );
    });

    it('should update headers dynamically without re-creating client or disconnecting active stream', () => {
      useHookHarness({
        url: TEST_URL,
        headers: { Authorization: 'Bearer token-v1' },
      });
      flushEffects();

      expect(mockNative.setup).toHaveBeenCalledTimes(1);
      expect(mockNative.dispose).not.toHaveBeenCalled();

      // Update headers only
      useHookHarness({
        url: TEST_URL,
        headers: { 'Authorization': 'Bearer token-v2', 'X-App-Version': '1.0' },
      });
      flushEffects();

      // Client should NOT be recreated or re-setup
      expect(mockNative.setup).toHaveBeenCalledTimes(1);
      expect(mockNative.dispose).not.toHaveBeenCalled();
      // Instead, setHeaders should be invoked directly on the active client
      expect(mockNative.setHeaders).toHaveBeenCalledWith({
        'Authorization': 'Bearer token-v2',
        'X-App-Version': '1.0',
      });
    });

    it('clears headers without recreating the client when headers becomes undefined', () => {
      useHookHarness({
        url: TEST_URL,
        headers: { Authorization: 'a' },
      });
      flushEffects();

      useHookHarness({
        url: TEST_URL,
        headers: undefined,
      });
      flushEffects();

      expect(mockNative.setHeaders).toHaveBeenLastCalledWith({});
      expect(NitroModules.createHybridObject).toHaveBeenCalledTimes(1);
      expect(mockNative.dispose).toHaveBeenCalledTimes(0);
    });

    it('replaces headers when a key is removed', () => {
      useHookHarness({
        url: TEST_URL,
        headers: { A: '1', B: '2' },
      });
      flushEffects();

      useHookHarness({
        url: TEST_URL,
        headers: { A: '1' },
      });
      flushEffects();

      expect(mockNative.setHeaders).toHaveBeenLastCalledWith({ A: '1' });
      expect(NitroModules.createHybridObject).toHaveBeenCalledTimes(1);
      expect(mockNative.dispose).not.toHaveBeenCalled();
    });

    it('keeps headers set with setHeaders() when the client is re-created', () => {
      const mounted = useHookHarness({
        url: TEST_URL,
        headers: { A: '1' },
        batchingIntervalMs: 10,
      });
      flushEffects();
      mounted.setHeaders({ Authorization: 'Bearer rotated' });

      // An unrelated option changes: the hook creates a new client
      useHookHarness({
        url: TEST_URL,
        headers: { A: '1' },
        batchingIntervalMs: 20,
      });
      flushEffects();

      expect(mockNative.setup).toHaveBeenCalledTimes(2);
      expect(mockNative.setup.mock.calls[1][0].headers).toEqual({
        Authorization: 'Bearer rotated',
      });
    });

    it('lets a change of the headers option take over from setHeaders()', () => {
      const mounted = useHookHarness({ url: TEST_URL, headers: { A: '1' } });
      flushEffects();
      mounted.setHeaders({ Authorization: 'Bearer rotated' });

      // Same value in a new object: setHeaders() stays in effect
      useHookHarness({ url: TEST_URL, headers: { A: '1' } });
      flushEffects();
      expect(mockNative.setHeaders).toHaveBeenLastCalledWith({
        Authorization: 'Bearer rotated',
      });

      // A new value: the option applies again, also to a client created later
      useHookHarness({ url: TEST_URL, headers: { A: '2' } });
      flushEffects();
      expect(mockNative.setHeaders).toHaveBeenLastCalledWith({ A: '2' });

      useHookHarness({
        url: TEST_URL,
        headers: { A: '2' },
        batchingIntervalMs: 20,
      });
      flushEffects();
      expect(mockNative.setup.mock.calls[1][0].headers).toEqual({ A: '2' });
    });

    it('creates the client once headers that made creation fail are fixed', () => {
      const onStateChange = jest.fn();
      const badOptions = {
        url: TEST_URL,
        headers: 'Bearer token' as unknown as Record<string, string>,
        onStateChange,
      };
      useHookHarness(badOptions);
      flushEffects();
      expect(useHookHarness(badOptions)).toMatchObject({
        state: 'failed',
        reason: 'invalid_config',
        client: null,
      });
      flushEffects();
      expect(mockNative.start).not.toHaveBeenCalled();

      mockNative.getState.mockReturnValue('connecting');
      const fixedOptions = {
        url: TEST_URL,
        headers: { Authorization: 'Bearer token' },
        onStateChange,
      };
      useHookHarness(fixedOptions);
      flushEffects();

      const recovered = useHookHarness(fixedOptions);
      expect(recovered.client).not.toBeNull();
      expect(recovered.state).toBe('connecting');
      expect(recovered.reason).toBeUndefined();
      expect(mockNative.setup.mock.calls.at(-1)[0].headers).toEqual({
        Authorization: 'Bearer token',
      });
      expect(mockNative.start).toHaveBeenCalledTimes(1);
    });

    it('should expose isReady flag accurately reflecting client readiness', () => {
      const initial = useHookHarness({ url: TEST_URL });
      expect(initial.isReady).toBe(false);
      expect(initial.client).toBeNull();

      flushEffects();

      const mounted = useHookHarness({ url: TEST_URL });
      expect(mounted.isReady).toBe(true);
      expect(mounted.client).not.toBeNull();
    });

    it('should warn in DEV when calling start/stop/setHeaders before client is initialized without throwing', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const result = useHookHarness({ url: TEST_URL, autoStart: false });

      expect(() => {
        result.start();
        result.stop();
        result.restart();
        result.flush();
        result.setHeaders({ a: '1' });
        result.setLastProcessedId('100');
      }).not.toThrow();

      expect(warnSpy).toHaveBeenCalledWith(
        '[useNitroSse] start() was called before the client was initialized.'
      );
      warnSpy.mockRestore();
    });

    describe('Defensive & Creative Usage Edge Cases for useNitroSse', () => {
      it('should handle null, undefined, and non-object options without throwing in render phase', () => {
        const errorSpy = jest
          .spyOn(console, 'error')
          .mockImplementation(() => {});

        expect(() => {
          const res1 = useHookHarness(null as any);
          expect(res1.state).toBe('idle');
          expect(res1.isReady).toBe(false);

          const res2 = useHookHarness(undefined as any);
          expect(res2.state).toBe('idle');

          const res3 = useHookHarness([] as any);
          expect(res3.state).toBe('idle');
        }).not.toThrow();

        expect(errorSpy).toHaveBeenCalled();
        errorSpy.mockRestore();
      });

      it('should remain idle and not attempt connection when URL is empty or whitespace-only', () => {
        const warnSpy = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {});

        const emptyUrlResult = useHookHarness({
          url: '',
          autoStart: true,
        });
        flushEffects();

        expect(emptyUrlResult.state).toBe('idle');
        expect(emptyUrlResult.client).toBeNull();
        expect(mockNative.setup).not.toHaveBeenCalled();

        // Calling start() with invalid URL warns and does not throw
        expect(() => emptyUrlResult.start()).not.toThrow();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            'Cannot start SSE stream: url is empty or invalid'
          )
        );

        warnSpy.mockRestore();
      });

      it('should isolate unhandled exceptions in onMessage without preventing custom event handlers from firing', () => {
        const errorSpy = jest
          .spyOn(console, 'error')
          .mockImplementation(() => {});
        const onMessageError = new Error('Bug in user onMessage!');
        const onMessage = jest.fn(() => {
          throw onMessageError;
        });
        const onCustomEvent = jest.fn();

        useHookHarness({
          url: TEST_URL,
          namedEventDispatch: 'legacy',
          onMessage,
          events: {
            score: onCustomEvent,
          },
        });
        flushEffects();

        // Native emits a custom score event
        nativeCallback([
          {
            type: 'message',
            event: 'score',
            data: JSON.stringify({ score: 10 }),
          },
        ]);

        // onMessage was called and threw, but error was caught and logged
        expect(onMessage).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(
          '[useNitroSse] Unhandled error in onMessage callback:',
          onMessageError
        );

        // onCustomEvent MUST still be called despite onMessage throwing!
        expect(onCustomEvent).toHaveBeenCalledTimes(1);
        expect(onCustomEvent).toHaveBeenCalledWith(
          expect.objectContaining({ event: 'score' })
        );

        errorSpy.mockRestore();
      });

      it('should isolate unhandled exceptions in custom event handlers', () => {
        const errorSpy = jest
          .spyOn(console, 'error')
          .mockImplementation(() => {});
        const customError = new Error('Custom handler exploded');
        const onCustom = jest.fn(() => {
          throw customError;
        });

        useHookHarness({
          url: TEST_URL,
          events: {
            crash: onCustom,
          },
        });
        flushEffects();

        expect(() => {
          nativeCallback([{ type: 'message', event: 'crash', data: 'data' }]);
        }).not.toThrow();

        expect(errorSpy).toHaveBeenCalledWith(
          "[useNitroSse] Unhandled error in events['crash'] callback:",
          customError
        );
        errorSpy.mockRestore();
      });

      it('should isolate unhandled exceptions in onOpen, onClose, onHeartbeat, and onStateChange', () => {
        const errorSpy = jest
          .spyOn(console, 'error')
          .mockImplementation(() => {});

        useHookHarness({
          url: TEST_URL,
          onOpen: () => {
            throw new Error('Explosion in onOpen');
          },
          onClose: () => {
            throw new Error('Explosion in onClose');
          },
          onHeartbeat: () => {
            throw new Error('Explosion in onHeartbeat');
          },
          onStateChange: () => {
            throw new Error('Explosion in onStateChange');
          },
        });
        flushEffects();

        expect(() => {
          nativeCallback([{ type: 'open' }]);
          nativeCallback([{ type: 'heartbeat', message: 'ping' }]);
          nativeCallback([{ type: 'state', state: 'reconnecting' }]);
          nativeCallback([{ type: 'close' }]);
        }).not.toThrow();

        expect(errorSpy).toHaveBeenCalledTimes(4);
        errorSpy.mockRestore();
      });

      it('should sanitize dirty headers returned from onBeforeRequest interceptor', async () => {
        let interceptor: any;
        mockNative.setup.mockImplementation(
          (_cfg: any, _onEvt: any, onBeforeReq: any) => {
            interceptor = onBeforeReq;
          }
        );

        useHookHarness({
          url: TEST_URL,
          onBeforeRequest: async () => ({
            'Dirty\r\nKey': 'dirty\nval',
            'Safe-Key': 'safe-val',
            'Numeric': 123 as any,
          }),
        });
        flushEffects();

        expect(interceptor).toBeDefined();
        const headers = await interceptor();
        expect(headers).toEqual({
          'DirtyKey': 'dirtyval',
          'Safe-Key': 'safe-val',
          'Numeric': '123',
        });
      });

      it('should handle onBeforeRequest rejecting or returning non-object without crashing', async () => {
        const errorSpy = jest
          .spyOn(console, 'error')
          .mockImplementation(() => {});
        const warnSpy = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {});
        let interceptor: any;
        mockNative.setup.mockImplementation(
          (_cfg: any, _onEvt: any, onBeforeReq: any) => {
            interceptor = onBeforeReq;
          }
        );

        useHookHarness({
          url: TEST_URL,
          onBeforeRequest: async () => 'not-an-object' as any,
        });
        flushEffects();

        const headers = await interceptor();
        expect(headers).toEqual({});
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            'onBeforeRequest returned an invalid headers value'
          ),
          'not-an-object'
        );

        warnSpy.mockRestore();
        errorSpy.mockRestore();
      });

      it('should return undefined safely from getStats when unmounted or uninitialized', () => {
        const result = useHookHarness({ url: TEST_URL });
        // Before effects run
        expect(result.getStats()).toBeUndefined();

        flushEffects();
        // After mount
        expect(result.getStats()).toEqual({
          totalBytesReceived: 1024,
          reconnectCount: 2,
        });

        unmount();
        // After unmount
        expect(result.getStats()).toBeUndefined();
      });
    });

    describe('Issues Resolution Tests (Issues 2, 4, 8)', () => {
      it('Issue 8: should not crash or invoke prototype methods when receiving __proto__, toString, or constructor event names', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const onCustom = jest.fn();
        useHookHarness({
          url: TEST_URL,
          events: {
            custom: onCustom,
          },
        });
        flushEffects();

        // Native emits event with event name '__proto__'
        expect(() => {
          nativeCallback([
            { type: 'message', event: '__proto__', data: 'polluted' },
          ]);
        }).not.toThrow();

        // Native emits event with event name 'toString'
        expect(() => {
          nativeCallback([
            { type: 'message', event: 'toString', data: 'to-string-data' },
          ]);
        }).not.toThrow();

        // Native emits event with event name 'constructor'
        expect(() => {
          nativeCallback([
            { type: 'message', event: 'constructor', data: 'constructor-data' },
          ]);
        }).not.toThrow();

        // Valid custom event still triggers
        nativeCallback([{ type: 'message', event: 'custom', data: 'hello' }]);
        expect(onCustom).toHaveBeenCalledWith(
          expect.objectContaining({ event: 'custom', data: 'hello' })
        );
      });

      it('Issue 2: should trigger onClose callback when connection state becomes closed', () => {
        const onClose = jest.fn();
        useHookHarness({
          url: TEST_URL,
          onClose,
        });
        flushEffects();

        nativeCallback([{ type: 'state', state: 'closed' }]);

        expect(onClose).toHaveBeenCalled();
      });

      it('should warn once per consecutive identical error when onError is omitted and reset on open', () => {
        const warnSpy = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {});
        const errorSpy = jest
          .spyOn(console, 'error')
          .mockImplementation(() => {});

        useHookHarness({ url: TEST_URL });
        flushEffects();
        warnSpy.mockClear();

        const errEvent = {
          type: 'error',
          message: 'Network lost',
          statusCode: 503,
          reason: 'http_error',
          data: '{"secret":"sensitive-body"}',
        };
        nativeCallback([errEvent]);
        nativeCallback([errEvent]);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('[useNitroSse] Unhandled SSE error:'),
          {
            type: 'error',
            statusCode: 503,
            message: 'Network lost',
            reason: 'http_error',
            retry: undefined,
            hasData: true,
            dataLength: errEvent.data.length,
          }
        );
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(
          'sensitive-body'
        );
        expect(errorSpy).not.toHaveBeenCalled();

        nativeCallback([{ type: 'open', statusCode: 200 }]);
        nativeCallback([errEvent]);
        expect(warnSpy).toHaveBeenCalledTimes(2);

        warnSpy.mockRestore();
        errorSpy.mockRestore();
      });

      it('should not warn on error events when onError callback is provided', () => {
        const warnSpy = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {});
        const onError = jest.fn();

        useHookHarness({ url: TEST_URL, onError });
        flushEffects();
        warnSpy.mockClear();

        nativeCallback([
          { type: 'error', message: 'Handled error', statusCode: 500 },
        ]);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(warnSpy).not.toHaveBeenCalled();

        warnSpy.mockRestore();
      });

      it('should warn in DEV when getStats throws', () => {
        const warnSpy = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {});
        mockNative.getStats.mockImplementationOnce(() => {
          throw new Error('Stats failure');
        });

        const result = useHookHarness({ url: TEST_URL });
        flushEffects();

        expect(result.getStats()).toBeUndefined();
        expect(warnSpy).toHaveBeenCalledWith(
          '[useNitroSse] Failed to get stats:',
          expect.any(Error)
        );

        warnSpy.mockRestore();
      });

      it('should not log unhandled SSE error for custom event: error delivered on message channel', () => {
        const customErrorHandler = jest.fn();

        useHookHarness({
          url: TEST_URL,
          events: { error: customErrorHandler },
        });
        flushEffects();

        const warnSpy = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {});
        nativeCallback([
          {
            type: 'message',
            event: 'error',
            data: '{"code":"RATE_LIMIT"}',
          },
        ]);

        expect(customErrorHandler).toHaveBeenCalledTimes(1);
        expect(warnSpy).not.toHaveBeenCalled();
        warnSpy.mockRestore();
      });
    });
  });

  describe('reason', () => {
    it('exposes the reason of the current state', () => {
      const onStateChange = jest.fn();
      const options: UseNitroSseOptions = { url: TEST_URL, onStateChange };
      useHookHarness(options);
      flushEffects();
      expect(useHookHarness(options).reason).toBeUndefined();

      nativeCallback([
        { type: 'state', state: 'reconnecting', reason: 'read_timeout' },
      ]);
      let result = useHookHarness(options);
      expect(result.state).toBe('reconnecting');
      expect(result.reason).toBe('read_timeout');
      expect(onStateChange).toHaveBeenLastCalledWith(
        'reconnecting',
        'read_timeout'
      );

      nativeCallback([{ type: 'state', state: 'open' }]);
      result = useHookHarness(options);
      expect(result.state).toBe('open');
      expect(result.reason).toBeUndefined();
    });

    it('updates reason when the same state arrives with a new reason', () => {
      const onStateChange = jest.fn();
      const options: UseNitroSseOptions = { url: TEST_URL, onStateChange };
      useHookHarness(options);
      flushEffects();

      nativeCallback([
        { type: 'state', state: 'reconnecting', reason: 'http_error' },
      ]);
      nativeCallback([
        { type: 'state', state: 'reconnecting', reason: 'network_error' },
      ]);

      expect(useHookHarness(options).reason).toBe('network_error');
      expect(onStateChange).toHaveBeenCalledTimes(2);
      expect(onStateChange).toHaveBeenLastCalledWith(
        'reconnecting',
        'network_error'
      );
    });

    it.each(['start', 'stop', 'restart'] as const)(
      '%s() clears the reason',
      (method) => {
        const options: UseNitroSseOptions = { url: TEST_URL };
        useHookHarness(options);
        flushEffects();
        nativeCallback([
          { type: 'state', state: 'reconnecting', reason: 'read_timeout' },
        ]);

        // Android reports `reconnecting` again after restart(), so the state alone does not change.
        mockNative.getState.mockReturnValue('reconnecting');
        useHookHarness(options)[method]();

        const result = useHookHarness(options);
        expect(result.state).toBe('reconnecting');
        expect(result.reason).toBeUndefined();
      }
    );

    it('keeps the reason when stop() leaves the stream failed', () => {
      const options: UseNitroSseOptions = { url: TEST_URL };
      useHookHarness(options);
      flushEffects();
      nativeCallback([
        { type: 'state', state: 'failed', reason: 'auth_limit' },
      ]);

      mockNative.getState.mockReturnValue('failed');
      useHookHarness(options).stop();

      const result = useHookHarness(options);
      expect(result.state).toBe('failed');
      expect(result.reason).toBe('auth_limit');
    });

    it('clears the reason when restart() leaves failed', () => {
      const options: UseNitroSseOptions = { url: TEST_URL };
      useHookHarness(options);
      flushEffects();
      nativeCallback([
        { type: 'state', state: 'failed', reason: 'auth_limit' },
      ]);

      mockNative.getState.mockReturnValue('connecting');
      useHookHarness(options).restart();

      const result = useHookHarness(options);
      expect(result.state).toBe('connecting');
      expect(result.reason).toBeUndefined();
    });

    it('does not carry the reason of a failed client over to a new one', () => {
      useHookHarness({ url: TEST_URL });
      flushEffects();
      nativeCallback([
        { type: 'state', state: 'failed', reason: 'auth_limit' },
      ]);

      mockNative.getState.mockReturnValue('failed');
      const nextOptions: UseNitroSseOptions = { url: `${TEST_URL}/other` };
      useHookHarness(nextOptions);
      flushEffects();

      const result = useHookHarness(nextOptions);
      expect(result.state).toBe('failed');
      expect(result.reason).toBeUndefined();
    });

    it('keeps the reason of a state event delivered synchronously by start()', () => {
      // The Web driver fails an unsupported URL before start() returns.
      mockNative.start.mockImplementation(() => {
        mockNative.getState.mockReturnValue('failed');
        nativeCallback([
          { type: 'state', state: 'failed', reason: 'invalid_config' },
        ]);
      });
      const options: UseNitroSseOptions = { url: TEST_URL };
      useHookHarness(options);
      flushEffects();

      const result = useHookHarness(options);
      expect(result.state).toBe('failed');
      expect(result.reason).toBe('invalid_config');
    });

    it('does not take the reason from error events', () => {
      const options: UseNitroSseOptions = {
        url: TEST_URL,
        onError: jest.fn(),
      };
      useHookHarness(options);
      flushEffects();
      nativeCallback([{ type: 'error', reason: 'network_error' }]);

      expect(useHookHarness(options).reason).toBeUndefined();
    });
  });

  describe('Server event names colliding with lifecycle names', () => {
    it('does not change hook state when the server sends `event: state`', () => {
      const onStateChange = jest.fn();
      const onMessage = jest.fn();
      const onServerState = jest.fn();
      const options: UseNitroSseOptions = {
        url: TEST_URL,
        onStateChange,
        onMessage,
        events: { state: onServerState },
      };

      useHookHarness(options);
      flushEffects();
      expect(useHookHarness(options).state).toBe('open');

      const serverStateEvent = {
        type: 'message',
        event: 'state',
        data: '{"phase":"lobby"}',
      };
      nativeCallback([serverStateEvent]);

      const result = useHookHarness(options);
      expect(result.state).toBe('open');
      expect(onStateChange).not.toHaveBeenCalled();
      // The payload is delivered to its named handler only.
      expect(onMessage).not.toHaveBeenCalled();
      expect(onServerState).toHaveBeenCalledWith(serverStateEvent);
    });

    it('still applies real state transitions after a server `event: state`', () => {
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      const onStateChange = jest.fn();
      const options: UseNitroSseOptions = { url: TEST_URL, onStateChange };

      useHookHarness(options);
      flushEffects();

      nativeCallback([
        { type: 'message', event: 'state', data: 'x' },
        { type: 'state', state: 'reconnecting' },
      ]);

      expect(onStateChange).toHaveBeenCalledTimes(1);
      expect(onStateChange).toHaveBeenCalledWith('reconnecting', undefined);
      expect(useHookHarness(options).state).toBe('reconnecting');
    });

    it.each([
      ['open', 'onOpen'],
      ['close', 'onClose'],
      ['error', 'onError'],
      ['heartbeat', 'onHeartbeat'],
      ['state', 'onStateChange'],
    ] as const)(
      'routes server `event: %s` to events[name] only',
      (name, callbackName) => {
        const lifecycleCallback = jest.fn();
        const onMessage = jest.fn();
        const namedHandler = jest.fn();

        useHookHarness({
          url: TEST_URL,
          [callbackName]: lifecycleCallback,
          onMessage,
          events: { [name]: namedHandler },
        });
        flushEffects();

        const serverEvent = { type: 'message', event: name, data: 'payload' };
        nativeCallback([serverEvent]);

        expect(namedHandler).toHaveBeenCalledTimes(1);
        expect(namedHandler).toHaveBeenCalledWith(serverEvent);
        expect(onMessage).not.toHaveBeenCalled();
        expect(lifecycleCallback).not.toHaveBeenCalled();
      }
    );
  });

  describe('named event routing', () => {
    const named = (event: string) => ({ type: 'message', event, data: 'x' });

    it('legacy mode calls onMessage for every message event', () => {
      const onMessage = jest.fn();
      const onCustom = jest.fn();
      useHookHarness({
        url: TEST_URL,
        namedEventDispatch: 'legacy',
        onMessage,
        events: { custom: onCustom },
      });
      flushEffects();

      nativeCallback([{ type: 'message', data: 'plain' }, named('custom')]);

      expect(onMessage).toHaveBeenCalledTimes(2);
      expect(onCustom).toHaveBeenCalledTimes(1);
    });

    it('ignores event names that are Object.prototype keys', () => {
      const errorSpy = jest
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const onMessage = jest.fn();
      useHookHarness({ url: TEST_URL, onMessage, events: {} });
      flushEffects();

      expect(() =>
        nativeCallback([
          named('constructor'),
          named('toString'),
          named('__proto__'),
        ])
      ).not.toThrow();

      expect(onMessage).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(3);
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    });

    it('does not warn about missing events handlers when onBatch is set', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const onBatch = jest.fn();
      useHookHarness({ url: TEST_URL, onBatch });
      flushEffects();

      nativeCallback([named('foo'), named('foo')]);

      expect(warnSpy).not.toHaveBeenCalled();
      expect(onBatch).toHaveBeenCalledWith([named('foo'), named('foo')]);
      warnSpy.mockRestore();
    });

    it('warns once per event name without an events handler', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      useHookHarness({ url: TEST_URL });
      flushEffects();

      nativeCallback([named('foo'), named('foo')]);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        `[useNitroSse] Event "foo" has no events handler and was dropped. Since v4 named events are no longer delivered to onMessage: add events: { 'foo': ... } or set namedEventDispatch: 'legacy'.`
      );
      warnSpy.mockRestore();
    });

    it.each([
      ['foo', 'foo'],
      ['error', 'message'],
    ])(
      'does not warn about "%s" when a %s listener on the returned client receives it',
      (eventName, listenerType) => {
        const warnSpy = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {});
        useHookHarness({ url: TEST_URL });
        flushEffects();
        const { client } = useHookHarness({ url: TEST_URL });
        const listener = jest.fn();
        client!.addEventListener(listenerType, listener);

        nativeCallback([named(eventName)]);

        expect(listener).toHaveBeenCalledTimes(1);
        expect(warnSpy).not.toHaveBeenCalled();
        warnSpy.mockRestore();
      }
    );

    it('reports a dropped reserved name once, from the hook only', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const onError = jest.fn();
      useHookHarness({ url: TEST_URL, onMessage: jest.fn(), onError });
      flushEffects();

      nativeCallback([named('error'), named('error')]);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          '[useNitroSse] Event "error" has no events handler and was dropped.'
        )
      );
      expect(onError).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('legacy mode warns once about a reserved name that nothing receives', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const onError = jest.fn();
      useHookHarness({
        url: TEST_URL,
        namedEventDispatch: 'legacy',
        onError,
      });
      flushEffects();

      nativeCallback([named('error'), named('error')]);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        `[useNitroSse] Event "error" has no handler and was dropped. The name is reserved for lifecycle events, so since v4 a server event using it does not reach the lifecycle callbacks: add events: { 'error': ... } or onMessage.`
      );
      expect(onError).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it.each(['onMessage', 'onBatch'] as const)(
      'legacy mode does not warn about a reserved name when %s is given',
      (receiverName) => {
        const warnSpy = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {});
        const receiver = jest.fn();
        useHookHarness({
          url: TEST_URL,
          namedEventDispatch: 'legacy',
          [receiverName]: receiver,
        });
        flushEffects();

        nativeCallback([named('error')]);

        expect(receiver).toHaveBeenCalledTimes(1);
        expect(warnSpy).not.toHaveBeenCalled();
        warnSpy.mockRestore();
      }
    );

    it('does not warn about unhandled SSE errors when onBatch is provided without onError', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const onBatch = jest.fn();
      useHookHarness({
        url: TEST_URL,
        onBatch,
      });
      flushEffects();

      nativeCallback([
        { type: 'error', message: 'network drop', reason: 'network_error' },
      ]);

      expect(onBatch).toHaveBeenCalledTimes(1);
      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('resets dropped-event warning tracking when the client is recreated on URL change', () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      useHookHarness({ url: TEST_URL });
      flushEffects();

      nativeCallback([named('foo')]);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      useHookHarness({ url: `${TEST_URL}?v=2` });
      flushEffects();

      nativeCallback([named('foo')]);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      warnSpy.mockRestore();
    });
  });

  describe('safeSerializeConfig', () => {
    it('should sort object keys deterministically', () => {
      const obj1 = { z: 1, a: 2, m: { y: 10, x: 20 } };
      const obj2 = { a: 2, z: 1, m: { x: 20, y: 10 } };
      expect(safeSerializeConfig(obj1)).toBe(safeSerializeConfig(obj2));
      expect(safeSerializeConfig(obj1)).toBe(
        '{"a":2,"m":{"x":20,"y":10},"z":1}'
      );
    });

    it('should handle circular references gracefully by substituting [Circular]', () => {
      const circularObj: any = { url: TEST_URL, retryIntervalMs: 1000 };
      circularObj.self = circularObj;
      const serialized = safeSerializeConfig(circularObj);
      expect(serialized).toContain('"self":"[Circular]"');
      expect(serialized).toContain(`"url":"${TEST_URL}"`);
    });

    it('should serialize BigInt values as strings', () => {
      const configWithBigInt = { id: 9007199254740991n, name: 'stream' };
      const serialized = safeSerializeConfig(configWithBigInt);
      expect(serialized).toBe('{"id":"9007199254740991","name":"stream"}');
    });

    it('should handle primitive and array values correctly', () => {
      expect(safeSerializeConfig(null)).toBe('null');
      expect(safeSerializeConfig(undefined)).toBe('undefined');
      expect(safeSerializeConfig('simple-string')).toBe('simple-string');
      expect(safeSerializeConfig(123)).toBe('123');
      expect(safeSerializeConfig([3, 2, 1])).toBe('[3,2,1]');
    });
  });
});
