import { NitroModules } from 'react-native-nitro-modules';

const TEST_URL = 'http://localhost:33333/events';

// Mock NitroModules
jest.mock('react-native-nitro-modules', () => {
  return {
    NitroModules: {
      createHybridObject: jest.fn(),
    },
  };
});

describe('NitroSseModule Unit Tests', () => {
  let mockNative: any;

  beforeEach(() => {
    jest.clearAllMocks();

    mockNative = {
      setup: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      setHeaders: jest.fn(),
      setHeartbeatEventsEnabled: jest.fn(),
      acknowledgeBatch: jest.fn(),
      setLastProcessedId: jest.fn(),
      getStats: jest.fn(),
      getState: jest.fn().mockReturnValue('idle'),
      flush: jest.fn(),
      restart: jest.fn(),
      dispose: jest.fn(),
    };

    (NitroModules.createHybridObject as jest.Mock).mockReturnValue(mockNative);
  });

  it('should call native setup method', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const config = { url: TEST_URL };
      const onBatch = jest.fn();

      createNitroSse({ ...config, onBatch });
      expect(mockNative.setup).toHaveBeenCalledWith(
        config,
        expect.any(Function)
      );
    });
  });

  describe('batch acknowledgement', () => {
    const createClient = (onBatch: jest.Mock) => {
      let client: any;
      jest.isolateModules(() => {
        client = require('../index').createNitroSse({ url: TEST_URL, onBatch });
      });
      const onEvent = mockNative.setup.mock.calls[0][1];
      return { client, onEvent };
    };
    const batch = [{ type: 'message', data: 'a' }];

    it('acknowledges each batch once, after the listeners ran', () => {
      const onBatch = jest.fn(() => {
        expect(mockNative.acknowledgeBatch).toHaveBeenCalledTimes(
          onBatch.mock.calls.length - 1
        );
      });
      const { onEvent } = createClient(onBatch);

      onEvent(batch);
      onEvent(batch);

      expect(onBatch).toHaveBeenCalledTimes(2);
      expect(mockNative.acknowledgeBatch).toHaveBeenCalledTimes(2);
    });

    it('does not call the disposed native object', () => {
      const onBatch = jest.fn();
      const { client, onEvent } = createClient(onBatch);
      onBatch.mockImplementation(() => client.dispose());

      onEvent(batch);
      onEvent(batch);

      expect(mockNative.dispose).toHaveBeenCalledTimes(1);
      expect(mockNative.acknowledgeBatch).not.toHaveBeenCalled();
    });
  });

  describe('NativeDriver', () => {
    it('acknowledges a batch whose dispatch throws', () => {
      jest.isolateModules(() => {
        const { NativeDriver } = require('../SseDriver');
        const driver = new NativeDriver(mockNative);
        driver.setDispatchEvents(() => {
          throw new Error('listener failed');
        });
        driver.setup({ url: TEST_URL });

        const onEvent = mockNative.setup.mock.calls[0][1];
        expect(() => onEvent([{ type: 'open' }])).toThrow('listener failed');
        expect(mockNative.acknowledgeBatch).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('heartbeat forwarding', () => {
    const createClient = () => {
      let client: any;
      jest.isolateModules(() => {
        client = require('../index').createNitroSse({ url: TEST_URL });
      });
      return client;
    };

    it('does not enable forwarding on creation', () => {
      createClient();
      expect(mockNative.setHeartbeatEventsEnabled).not.toHaveBeenCalled();
    });

    it('enables forwarding with the first heartbeat listener', () => {
      const client = createClient();
      client.addEventListener('heartbeat', jest.fn());
      client.addEventListener('heartbeat', jest.fn());

      expect(mockNative.setHeartbeatEventsEnabled.mock.calls).toEqual([[true]]);
    });

    it('disables forwarding when the last heartbeat listener is removed', () => {
      const client = createClient();
      const first = jest.fn();
      const second = jest.fn();
      client.addEventListener('heartbeat', first);
      client.addEventListener('heartbeat', second);

      client.removeEventListener('heartbeat', first);
      expect(mockNative.setHeartbeatEventsEnabled.mock.calls).toEqual([[true]]);
      client.removeEventListener('heartbeat', second);

      expect(mockNative.setHeartbeatEventsEnabled.mock.calls).toEqual([
        [true],
        [false],
      ]);
    });

    it('disables forwarding on removeAllEventListeners()', () => {
      const client = createClient();

      client.addEventListener('heartbeat', jest.fn());
      client.removeAllEventListeners();
      expect(mockNative.setHeartbeatEventsEnabled).toHaveBeenLastCalledWith(
        false
      );

      client.addEventListener('heartbeat', jest.fn());
      client.removeAllEventListeners('heartbeat');
      expect(mockNative.setHeartbeatEventsEnabled.mock.calls).toEqual([
        [true],
        [false],
        [true],
        [false],
      ]);
    });

    it('does not call the driver after dispose()', () => {
      const { NitroSseClient } = require('../NitroSseClient');
      const fakeDriver = makeFakeDriver();
      const client = new NitroSseClient(fakeDriver, { url: TEST_URL });
      client.addEventListener('heartbeat', jest.fn());

      client.dispose();

      expect(fakeDriver.setHeartbeatEventsEnabled.mock.calls).toEqual([[true]]);
      expect(
        fakeDriver.setHeartbeatEventsEnabled.mock.invocationCallOrder[0]!
      ).toBeLessThan(fakeDriver.dispose.mock.invocationCallOrder[0]!);
    });
  });

  it('should call native start method', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const NitroSseModule = createNitroSse({ url: TEST_URL });
      NitroSseModule.start();
      expect(mockNative.start).toHaveBeenCalled();
    });
  });

  it('should call native stop method', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const NitroSseModule = createNitroSse({ url: TEST_URL });
      NitroSseModule.stop();
      expect(mockNative.stop).toHaveBeenCalled();
    });
  });

  it('setHeaders forwards the sanitized replacement set', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const client = createNitroSse({
        url: TEST_URL,
        headers: { Authorization: 'a' },
      });
      client.setHeaders({ 'X-Tenant': 'u' });
      expect(mockNative.setHeaders).toHaveBeenCalledTimes(1);
      expect(mockNative.setHeaders).toHaveBeenCalledWith({ 'X-Tenant': 'u' });
    });
  });

  it('setHeaders accepts an empty object', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const client = createNitroSse({
        url: TEST_URL,
        headers: { Authorization: 'a' },
      });
      client.setHeaders({});
      expect(mockNative.setHeaders).toHaveBeenCalledWith({});
    });
  });

  it('setHeaders rejects non-object values', () => {
    jest.isolateModules(() => {
      const { createNitroSse, NitroSseValidationError } = require('../index');
      const client = createNitroSse({ url: TEST_URL });

      for (const value of [null, [], 'Authorization']) {
        let thrown: any;
        try {
          client.setHeaders(value as any);
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(NitroSseValidationError);
        expect(thrown.code).toBe('INVALID_ARGUMENT');
        expect(thrown.message).toContain('setHeaders:');
      }
      expect(mockNative.setHeaders).not.toHaveBeenCalled();
    });
  });

  it('should bubble up errors thrown by native methods', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const NitroSseModule = createNitroSse({ url: TEST_URL });
      const error = new Error('Native start failed');
      mockNative.start.mockImplementation(() => {
        throw error;
      });

      expect(() => NitroSseModule.start()).toThrow('Native start failed');
    });
  });

  it('should correctly pass event callbacks to native', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const onBatch = jest.fn();
      const config = { url: TEST_URL };

      createNitroSse({ ...config, onBatch });

      // Verify setup was called
      expect(mockNative.setup).toHaveBeenCalledWith(
        config,
        expect.any(Function)
      );

      // Simulate native side calling the callback
      const registeredCallback = mockNative.setup.mock.calls[0][1];
      const testEvent = {
        type: 'message',
        data: '{"foo":"bar"}',
      };
      registeredCallback([testEvent]);

      expect(onBatch).toHaveBeenCalledWith([testEvent]);
    });
  });

  it('should handle complex stats objects from native', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const NitroSseModule = createNitroSse({ url: TEST_URL });
      const mockStats = {
        totalBytesReceived: 1024,
        reconnectCount: 5,
        lastErrorTime: 1234567890,
        lastErrorCode: 'TIMEOUT',
      };
      mockNative.getStats.mockReturnValue(mockStats);

      const stats = NitroSseModule.getStats();
      expect(stats).toEqual(mockStats);
      expect(mockNative.getStats).toHaveBeenCalled();
    });
  });

  it('should log debug message if createHybridObject throws error', () => {
    jest.isolateModules(() => {
      const consoleDebugSpy = jest
        .spyOn(console, 'debug')
        .mockImplementation(() => {});
      (NitroModules.createHybridObject as jest.Mock).mockImplementation(() => {
        throw new Error('Test Error');
      });

      // Re-require to trigger the top-level try-catch
      try {
        const { createNitroSse } = require('../index');
        createNitroSse({ url: TEST_URL });
      } catch {
        // Ignore the subsequent error about module not found
      }

      expect(consoleDebugSpy).toHaveBeenCalledWith(
        'Native NitroSse not found. This might be a test environment or web.'
      );
      consoleDebugSpy.mockRestore();
    });
  });

  it('should throw error if native module is not found', () => {
    jest.isolateModules(() => {
      (NitroModules.createHybridObject as jest.Mock).mockReturnValue(undefined);
      expect(() => {
        const { createNitroSse } = require('../index');
        createNitroSse({ url: TEST_URL });
      }).toThrow('NitroSse: Native module not found');
    });
  });

  it('should handle backpressure by buffering events when batching is enabled', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const onBatch = jest.fn();
      const config = {
        url: TEST_URL,
        batchingIntervalMs: 500,
      };

      createNitroSse({ ...config, onBatch });
      expect(mockNative.setup).toHaveBeenCalledWith(
        config,
        expect.any(Function)
      );

      // Simulate native buffering behavior (conceptual check only as logic is native)
      // We verify that the config passed includes the batching parameters
      const passedConfig = mockNative.setup.mock.calls[0][0];
      expect(passedConfig.batchingIntervalMs).toBe(500);
    });
  });

  it('should respect maxBufferSize configuration', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const onBatch = jest.fn();
      const config = {
        url: TEST_URL,
        maxBufferSize: 50,
      };

      createNitroSse({ ...config, onBatch });

      const passedConfig = mockNative.setup.mock.calls[0][0];
      expect(passedConfig.maxBufferSize).toBe(50);
    });
  });

  it('should call native flush method', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const NitroSseModule = createNitroSse({ url: TEST_URL });
      NitroSseModule.flush();
      expect(mockNative.flush).toHaveBeenCalled();
    });
  });

  it('should call native restart method', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const NitroSseModule = createNitroSse({ url: TEST_URL });
      NitroSseModule.restart();
      expect(mockNative.restart).toHaveBeenCalled();
    });
  });

  it('should call native setLastProcessedId method', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const NitroSseModule = createNitroSse({ url: TEST_URL });
      const testId = 'event-123';

      NitroSseModule.setLastProcessedId(testId);
      expect(mockNative.setLastProcessedId).toHaveBeenCalledWith(testId);
    });
  });

  it('should create separate native instances for each factory call', () => {
    jest.isolateModules(() => {
      (NitroModules.createHybridObject as jest.Mock).mockImplementation(() => ({
        ...mockNative,
      }));
      const { createNitroSse } = require('../index');
      const instance1 = createNitroSse({ url: TEST_URL });
      const instance2 = createNitroSse({ url: TEST_URL });

      expect(NitroModules.createHybridObject).toHaveBeenCalledTimes(2);
      expect(instance1).not.toBe(instance2);
    });
  });

  it('should pass all config parameters correctly', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const onBatch = jest.fn();
      const fullConfig = {
        url: TEST_URL,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Custom': 'Value' },
        body: JSON.stringify({ room: '123' }),
        backgroundExecution: true,
        batchingIntervalMs: 100,
        maxBufferSize: 5000,
        retryIntervalMs: 1500,
        maxRetryIntervalMs: 45000,
        jitterFactor: 0.3,
        maxReconnectAttempts: 10,
      };

      createNitroSse({ ...fullConfig, onBatch } as any);
      expect(mockNative.setup).toHaveBeenCalledWith(
        { ...fullConfig, method: 'post' },
        expect.any(Function)
      );
    });
  });

  it('should support onBeforeRequest interceptor', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const onBatch = jest.fn();
      const onBeforeRequest = async () => ({
        Authorization: 'Bearer interceptor-token',
      });
      const configWithInterceptor = {
        url: TEST_URL,
        onBeforeRequest,
      };

      createNitroSse({ ...configWithInterceptor, onBatch } as any);
      expect(mockNative.setup).toHaveBeenCalledWith(
        expect.objectContaining({
          url: TEST_URL,
        }),
        expect.any(Function),
        expect.any(Function)
      );
      const passedInterceptor = mockNative.setup.mock.calls[0][2];
      expect(typeof passedInterceptor).toBe('function');
    });
  });

  it('should give each client its own onBeforeRequest, or none', async () => {
    const { createNitroSse } = require('../index');

    const interceptorA = jest.fn().mockResolvedValue({ 'X-Auth': 'A' });
    const interceptorB = jest.fn().mockResolvedValue({ 'X-Auth': 'B' });

    createNitroSse({ url: TEST_URL, onBeforeRequest: interceptorA });
    expect(mockNative.setup).toHaveBeenCalledTimes(1);
    const passedA = mockNative.setup.mock.calls[0][2];
    expect(typeof passedA).toBe('function');
    await passedA();
    expect(interceptorA).toHaveBeenCalledTimes(1);

    createNitroSse({ url: TEST_URL, onBeforeRequest: interceptorB });
    expect(mockNative.setup).toHaveBeenCalledTimes(2);
    const passedB = mockNative.setup.mock.calls[1][2];
    expect(typeof passedB).toBe('function');
    await passedB();
    expect(interceptorA).toHaveBeenCalledTimes(1);
    expect(interceptorB).toHaveBeenCalledTimes(1);

    createNitroSse({ url: TEST_URL });
    expect(mockNative.setup).toHaveBeenCalledTimes(3);
    expect(mockNative.setup.mock.calls[2]).toHaveLength(2);
  });

  it('should dispatch events to typed listeners', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const NitroSseModule = createNitroSse({ url: TEST_URL });
      const messageListener = jest.fn();
      const customEventListener = jest.fn();

      NitroSseModule.addEventListener('message', messageListener);
      NitroSseModule.addEventListener('update', customEventListener);

      // Simulate native side calling the callback
      const registeredCallback = mockNative.setup.mock.calls[0][1];
      const events = [
        { type: 'message', data: 'hello' },
        { type: 'message', data: 'world', event: 'update' },
        { type: 'message', data: 'again', event: 'message' },
      ];
      registeredCallback(events);

      expect(messageListener).toHaveBeenCalledTimes(2);
      expect(messageListener).toHaveBeenNthCalledWith(1, events[0]);
      expect(messageListener).toHaveBeenNthCalledWith(2, events[2]);

      expect(customEventListener).toHaveBeenCalledTimes(1);
      expect(customEventListener).toHaveBeenCalledWith(events[1]);
    });
  });

  it.each(['open', 'error', 'close', 'heartbeat', 'state'])(
    'delivers server `event: %s` to message listeners only',
    (name) => {
      jest.isolateModules(() => {
        const { createNitroSse } = require('../index');
        const client = createNitroSse({ url: TEST_URL });
        const messageListener = jest.fn();
        const lifecycleListener = jest.fn();
        client.addEventListener('message', messageListener);
        client.addEventListener(name, lifecycleListener);

        const serverEvent = { type: 'message', event: name, data: 'payload' };
        mockNative.setup.mock.calls[0][1]([serverEvent]);

        expect(messageListener).toHaveBeenCalledTimes(1);
        expect(messageListener).toHaveBeenCalledWith(serverEvent);
        expect(messageListener.mock.calls[0][0].event).toBe(name);
        expect(lifecycleListener).not.toHaveBeenCalled();
        client.dispose();
      });
    }
  );

  it('synthesized close event has only its type', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const client = createNitroSse({ url: TEST_URL });
      const closeListener = jest.fn();
      client.addEventListener('close', closeListener);

      mockNative.setup.mock.calls[0][1]([{ type: 'state', state: 'closed' }]);

      expect(closeListener).toHaveBeenCalledTimes(1);
      expect(closeListener.mock.calls[0][0]).toEqual({ type: 'close' });
      client.dispose();
    });
  });

  it('does not synthesize close or report unhandled errors for server lifecycle-named events', () => {
    jest.isolateModules(() => {
      const { createNitroSse } = require('../index');
      const client = createNitroSse({ url: TEST_URL });
      const closeListener = jest.fn();
      client.addEventListener('close', closeListener);
      client.addEventListener('message', jest.fn());
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

      mockNative.setup.mock.calls[0][1]([
        { type: 'message', event: 'state', data: 'closed', state: undefined },
        { type: 'message', event: 'error', data: '{"code":"X"}' },
      ]);

      expect(closeListener).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
      client.dispose();
    });
  });

  describe('native event shape', () => {
    it('drops the fields native left unset, so an event has only the keys of its kind', () => {
      const onBatch = jest.fn();
      let client: any;
      jest.isolateModules(() => {
        client = require('../index').createNitroSse({ url: TEST_URL, onBatch });
      });
      const onMessage = jest.fn();
      const onState = jest.fn();
      client.addEventListener('message', onMessage);
      client.addEventListener('state', onState);

      // Nitro turns the flat struct into an object with every field as a key
      const unset = {
        data: undefined,
        id: undefined,
        event: undefined,
        message: undefined,
        statusCode: undefined,
        retry: undefined,
        state: undefined,
        reason: undefined,
      };
      mockNative.setup.mock.calls[0][1]([
        { ...unset, type: 'message', data: 'x' },
        { ...unset, type: 'state', state: 'open' },
      ]);

      const message = onMessage.mock.calls[0][0];
      expect(Object.keys(message).sort()).toEqual(['data', 'type']);
      expect('statusCode' in message).toBe(false);
      const state = onState.mock.calls[0][0];
      expect(Object.keys(state).sort()).toEqual(['state', 'type']);
      expect('data' in state).toBe(false);
      // onBatch sees the same objects as the listeners
      expect(onBatch.mock.calls[0][0][0]).toBe(message);
      expect(onBatch.mock.calls[0][0][1]).toBe(state);
      client.dispose();
    });
  });

  describe('named event dispatch', () => {
    const createClient = (options: Record<string, unknown> = {}) => {
      let client: any;
      jest.isolateModules(() => {
        client = require('../index').createNitroSse({
          url: TEST_URL,
          ...options,
        });
      });
      return client;
    };
    const emit = (events: object[]) =>
      mockNative.setup.mock.calls[0][1](events);
    const named = (event: string) => ({ type: 'message', event, data: 'x' });

    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      warnSpy.mockRestore();
    });

    it('legacy mode delivers named events to both message and name listeners', () => {
      const client = createClient({ namedEventDispatch: 'legacy' });
      const messageListener = jest.fn();
      const updateListener = jest.fn();
      const openListener = jest.fn();
      client.addEventListener('message', messageListener);
      client.addEventListener('update', updateListener);
      client.addEventListener('open', openListener);

      emit([named('update')]);
      expect(messageListener).toHaveBeenCalledTimes(1);
      expect(updateListener).toHaveBeenCalledTimes(1);

      emit([named('open')]);
      expect(messageListener).toHaveBeenCalledTimes(2);
      expect(openListener).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      client.dispose();
    });

    it('ignores whitespace around an event name, as addEventListener does', () => {
      const client = createClient();
      const priceListener = jest.fn();
      const messageListener = jest.fn();
      client.addEventListener(' price ', priceListener);
      client.addEventListener('message', messageListener);

      const padded = named(' price ');
      emit([padded, named('price')]);
      expect(priceListener).toHaveBeenCalledTimes(2);
      // The event itself keeps the name as the server sent it
      expect(priceListener.mock.calls[0][0]).toStrictEqual(padded);
      expect(messageListener).not.toHaveBeenCalled();

      // A name that is only whitespace, or `message` with whitespace, is the default event
      emit([named('  '), named('message ')]);
      expect(messageListener).toHaveBeenCalledTimes(2);
      expect(priceListener).toHaveBeenCalledTimes(2);

      // The warning names the listener that would receive the event
      emit([named('qty ')]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain(
        "addEventListener('qty', ...)"
      );
      client.dispose();
    });

    it('warns once per unhandled event name in whatwg mode', () => {
      const client = createClient();
      emit([named('foo'), named('foo')]);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        `[NitroSse] Event "foo" has no listener and was dropped. Since v4 named events are no longer delivered to 'message' listeners: add addEventListener('foo', ...) or set namedEventDispatch: 'legacy'.`
      );

      warnSpy.mockClear();
      client.addEventListener('bar', jest.fn());
      emit([named('bar')]);
      expect(warnSpy).not.toHaveBeenCalled();

      client._setMessageTap(jest.fn());
      emit([named('baz')]);
      expect(warnSpy).not.toHaveBeenCalled();
      client.dispose();
    });

    it('does not warn about unhandled names when onBatch is set', () => {
      const onBatch = jest.fn();
      const client = createClient({ onBatch });
      emit([named('foo'), named('foo')]);

      expect(warnSpy).not.toHaveBeenCalled();
      expect(onBatch.mock.calls[0][0]).toEqual([named('foo'), named('foo')]);
      client.dispose();
    });

    const reservedWarning = (name: string) =>
      `[NitroSse] Event "${name}" has no 'message' listener and was dropped. The name is reserved for lifecycle events, so since v4 a server event using it is delivered to 'message' listeners only: add addEventListener('message', ...).`;

    it.each(['whatwg', 'legacy'])(
      'warns once per reserved event name that nothing receives in %s mode',
      (namedEventDispatch) => {
        const client = createClient({ namedEventDispatch });
        const lifecycleListener = jest.fn();
        const names = ['open', 'error', 'close', 'heartbeat', 'state'];
        names.forEach((name) =>
          client.addEventListener(name, lifecycleListener)
        );

        emit(names.map(named));
        emit(names.map(named));

        expect(warnSpy.mock.calls).toEqual(
          names.map((name) => [reservedWarning(name)])
        );
        expect(lifecycleListener).not.toHaveBeenCalled();
        client.dispose();
      }
    );

    it('does not warn about reserved names when something receives them', () => {
      const listening = createClient();
      const messageListener = jest.fn();
      listening.addEventListener('message', messageListener);
      emit([named('error')]);
      expect(messageListener).toHaveBeenCalledTimes(1);
      listening.dispose();

      mockNative.setup.mockClear();
      const onBatch = jest.fn();
      const batching = createClient({ onBatch });
      emit([named('error')]);
      expect(onBatch).toHaveBeenCalledTimes(1);
      batching.dispose();

      mockNative.setup.mockClear();
      const tap = jest.fn();
      const tapped = createClient();
      tapped._setMessageTap(tap);
      emit([named('error')]);
      expect(tap).toHaveBeenCalledTimes(1);
      tapped.dispose();

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('stops tracking unhandled names after 100', () => {
      const client = createClient();
      emit(Array.from({ length: 150 }, (_, i) => named(`name-${i}`)));

      expect(warnSpy).toHaveBeenCalledTimes(100);
      client.dispose();
    });

    it('a throwing message tap does not stop dispatch', () => {
      const errorSpy = jest
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const client = createClient();
      const messageListener = jest.fn();
      const updateListener = jest.fn();
      client.addEventListener('message', messageListener);
      client.addEventListener('update', updateListener);
      const tap = jest.fn(() => {
        throw new Error('tap failed');
      });
      client._setMessageTap(tap);

      emit([named('update'), { type: 'message', data: 'plain' }]);

      expect(tap).toHaveBeenCalledTimes(2);
      expect(updateListener).toHaveBeenCalledTimes(1);
      expect(messageListener).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(2);
      errorSpy.mockRestore();
      client.dispose();
    });

    it('rejects an invalid namedEventDispatch', () => {
      jest.isolateModules(() => {
        const { createNitroSse, NitroSseValidationError } = require('../index');
        let thrown: any;
        try {
          createNitroSse({ url: TEST_URL, namedEventDispatch: 'x' as any });
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(NitroSseValidationError);
        expect(thrown.code).toBe('INVALID_CONFIG');
      });
    });

    it('does not forward namedEventDispatch to native', () => {
      const client = createClient({ namedEventDispatch: 'legacy' });
      expect(mockNative.setup.mock.calls[0][0]).not.toHaveProperty(
        'namedEventDispatch'
      );
      client.dispose();
    });
  });

  describe('createNitroSse(options)', () => {
    it('configures the driver exactly once without starting', () => {
      jest.isolateModules(() => {
        const { createNitroSse } = require('../index');
        createNitroSse({
          url: TEST_URL,
          onBeforeRequest: async () => ({}),
          onBatch: jest.fn(),
        });

        expect(mockNative.setup).toHaveBeenCalledTimes(1);
        const passedConfig = mockNative.setup.mock.calls[0][0];
        expect(passedConfig).not.toHaveProperty('onBeforeRequest');
        expect(passedConfig).not.toHaveProperty('onBatch');
        expect(mockNative.start).toHaveBeenCalledTimes(0);
      });
    });

    it('onBatch receives each batch before listeners', () => {
      jest.isolateModules(() => {
        const { createNitroSse } = require('../index');
        const order: string[] = [];
        const onBatch = jest.fn(() => {
          order.push('batch');
        });
        const client = createNitroSse({ url: TEST_URL, onBatch });
        client.addEventListener('message', () => {
          order.push('listener');
        });

        const batch = [{ type: 'message', data: 'hello' }];
        mockNative.setup.mock.calls[0][1](batch);

        expect(order).toEqual(['batch', 'listener']);
        expect(onBatch).toHaveBeenCalledTimes(1);
        expect(onBatch.mock.calls[0]).toEqual([batch]);
        client.dispose();
      });
    });

    it('isolates exceptions thrown by onBatch', () => {
      jest.isolateModules(() => {
        const { createNitroSse } = require('../index');
        const errorSpy = jest
          .spyOn(console, 'error')
          .mockImplementation(() => {});
        const onBatch = jest.fn(() => {
          throw new Error('Exploding onBatch');
        });
        const typedListener = jest.fn();
        const client = createNitroSse({ url: TEST_URL, onBatch });
        client.addEventListener('message', typedListener);

        const event = { type: 'message' as const, data: 'hello' };
        expect(() => mockNative.setup.mock.calls[0][1]([event])).not.toThrow();

        expect(onBatch).toHaveBeenCalledTimes(1);
        expect(typedListener).toHaveBeenCalledWith(event);
        expect(errorSpy).toHaveBeenCalledWith(
          '[NitroSse] Error in onBatch callback:',
          expect.any(Error)
        );
        errorSpy.mockRestore();
        client.dispose();
      });
    });

    it('rejects a non-function onBatch', () => {
      jest.isolateModules(() => {
        const { createNitroSse, NitroSseValidationError } = require('../index');

        let thrown: unknown;
        try {
          createNitroSse({ url: TEST_URL, onBatch: 1 as any });
        } catch (error) {
          thrown = error;
        }

        expect(thrown).toBeInstanceOf(NitroSseValidationError);
        expect((thrown as any).code).toBe('INVALID_CONFIG');
      });
    });

    it('disposes the native object when options are invalid', () => {
      jest.isolateModules(() => {
        const { createNitroSse, NitroSseValidationError } = require('../index');

        expect(() => createNitroSse({ url: '' })).toThrow(
          NitroSseValidationError
        );
        expect(mockNative.dispose).toHaveBeenCalledTimes(1);
        expect(mockNative.setup).toHaveBeenCalledTimes(0);
      });
    });
  });

  describe('autoParseJSON', () => {
    function createClient(options: Record<string, unknown> = {}) {
      let client: any;
      jest.isolateModules(() => {
        const { createNitroSse } = require('../index');
        client = createNitroSse({ url: TEST_URL, ...options });
      });
      const received: any[] = [];
      client.addEventListener('message', (e: any) => received.push(e));
      client.addEventListener('error', (e: any) => received.push(e));
      const nativeCallback = (events: any[]) =>
        mockNative.setup.mock.calls[0][1](events);
      return { client, received, nativeCallback };
    }

    function parseOne(data: string): unknown {
      const { client, received, nativeCallback } = createClient({
        autoParseJSON: true,
      });
      nativeCallback([{ type: 'message', data }]);
      client.dispose();
      expect(received).toHaveLength(1);
      return received[0].parsedData;
    }

    it('parses a JSON object the way JSON.parse does', () => {
      const data = '{"a":true,"b":null,"n":9007199254740993}';
      const parsedData: any = parseOne(data);
      expect(parsedData).toEqual(JSON.parse(data));
      expect(parsedData.a).toBe(true);
      expect(parsedData.b).toBe(null);
      expect(typeof parsedData.n).toBe('number');
    });

    it.each([
      ['[1,2]', [1, 2]],
      ['42', 42],
      ['null', null],
    ])('parses the non-object JSON root %s', (data, expected) => {
      expect(parseOne(data)).toEqual(expected);
    });

    it('leaves parsedData undefined for data that is not JSON, without throwing or logging', () => {
      const errorSpy = jest
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      let parsedData: unknown = 'unset';
      expect(() => {
        parsedData = parseOne('not json');
      }).not.toThrow();
      expect(parsedData).toBeUndefined();
      expect(errorSpy).toHaveBeenCalledTimes(0);
      errorSpy.mockRestore();
    });

    it('leaves parsedData undefined for empty data', () => {
      expect(parseOne('')).toBeUndefined();
    });

    it('skips parsing when autoParseJSON is off', () => {
      const parseSpy = jest.spyOn(JSON, 'parse');
      const { client, received, nativeCallback } = createClient();
      nativeCallback([{ type: 'message', data: '{"a":1}' }]);
      expect(parseSpy).toHaveBeenCalledTimes(0);
      expect(received[0].parsedData).toBeUndefined();
      parseSpy.mockRestore();
      client.dispose();
    });

    it('does not parse error events', () => {
      const { client, received, nativeCallback } = createClient({
        autoParseJSON: true,
      });
      nativeCallback([{ type: 'error', statusCode: 500, data: '{"x":1}' }]);
      expect(received).toHaveLength(1);
      expect(received[0]).not.toHaveProperty('parsedData');
      expect(received[0].data).toBe('{"x":1}');
      client.dispose();
    });

    it('does not forward autoParseJSON to the driver', () => {
      const { client } = createClient({ autoParseJSON: true });
      expect(mockNative.setup.mock.calls[0][0]).not.toHaveProperty(
        'autoParseJSON'
      );
      client.dispose();
    });

    it('onBatch sees parsedData', () => {
      const onBatch = jest.fn();
      const { client, nativeCallback } = createClient({
        autoParseJSON: true,
        onBatch,
      });
      nativeCallback([{ type: 'message', data: '{"a":1}' }]);
      expect(onBatch).toHaveBeenCalledTimes(1);
      expect(onBatch.mock.calls[0][0][0].parsedData).toEqual({ a: 1 });
      client.dispose();
    });
  });

  describe('NitroSseClient', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('should support dispose() to cleanup listeners and call native dispose', () => {
      jest.isolateModules(() => {
        const { createNitroSse } = require('../index');
        const NitroSseModule = createNitroSse({ url: TEST_URL });
        const messageListener = jest.fn();

        NitroSseModule.addEventListener('message', messageListener);

        NitroSseModule.dispose();
        expect(mockNative.dispose).toHaveBeenCalled();
      });
    });

    it('should route custom events to their own listener only', () => {
      jest.isolateModules(() => {
        const { createNitroSse } = require('../index');
        let nativeCallback: any;
        mockNative.setup.mockImplementation((_config: any, cb: any) => {
          nativeCallback = cb;
        });

        const NitroSseModule = createNitroSse({ url: TEST_URL });
        const genericMessageListener = jest.fn();
        const customListener = jest.fn();

        NitroSseModule.addEventListener('message', genericMessageListener);
        NitroSseModule.addEventListener('custom_notification', customListener);

        // Trigger custom event
        nativeCallback([
          {
            type: 'message',
            event: 'custom_notification',
            data: '{"id":1}',
            id: 'evt-1',
          },
        ]);

        expect(customListener).toHaveBeenCalledTimes(1);
        expect(genericMessageListener).not.toHaveBeenCalled();

        // Trigger normal message event
        nativeCallback([
          {
            type: 'message',
            event: 'message',
            data: '{"id":2}',
            id: 'evt-2',
          },
        ]);

        expect(customListener).toHaveBeenCalledTimes(1);
        expect(genericMessageListener).toHaveBeenCalledTimes(1);
      });
    });

    it('should support removeEventListener and removeAllEventListeners', () => {
      jest.isolateModules(() => {
        const { createNitroSse } = require('../index');
        let nativeCallback: any;
        mockNative.setup.mockImplementation((_config: any, cb: any) => {
          nativeCallback = cb;
        });
        const NitroSseModule = createNitroSse({ url: TEST_URL });
        const listenerA = jest.fn();
        const listenerB = jest.fn();

        NitroSseModule.addEventListener('message', listenerA);
        NitroSseModule.addEventListener('message', listenerB);

        NitroSseModule.removeEventListener('message', listenerA);
        nativeCallback([{ type: 'message', data: 'hello' }]);

        expect(listenerA).not.toHaveBeenCalled();
        expect(listenerB).toHaveBeenCalledTimes(1);

        NitroSseModule.removeAllEventListeners('message');
        nativeCallback([{ type: 'message', data: 'world' }]);

        expect(listenerB).toHaveBeenCalledTimes(1);
      });
    });

    it('should not dispatch events to listeners after dispose() is called', () => {
      jest.isolateModules(() => {
        const { createNitroSse } = require('../index');
        let nativeCallback: any;
        mockNative.setup.mockImplementation((_config: any, cb: any) => {
          nativeCallback = cb;
        });
        const NitroSseModule = createNitroSse({ url: TEST_URL });
        const messageListener = jest.fn();

        NitroSseModule.addEventListener('message', messageListener);

        NitroSseModule.dispose();

        expect(nativeCallback).toBeDefined();
        nativeCallback([{ type: 'message', data: 'late event' }]);

        expect(messageListener).not.toHaveBeenCalled();
      });
    });

    it('should pass maxAuthRetries parameter to native setup', () => {
      jest.isolateModules(() => {
        const { createNitroSse } = require('../index');
        createNitroSse({
          url: TEST_URL,
          maxAuthRetries: 5,
        });

        expect(mockNative.setup).toHaveBeenCalledWith(
          expect.objectContaining({ maxAuthRetries: 5 }),
          expect.any(Function)
        );
      });
    });

    describe('Defensive Programming Hardening', () => {
      it('should throw error when calling methods on a disposed NitroSseClient instance', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          const client = createNitroSse({ url: TEST_URL });
          client.dispose();

          expect(client.isDisposed).toBe(true);
          expect(client.getState()).toBe('closed');
          expect(client.getStats()).toEqual(
            expect.objectContaining({
              totalBytesReceived: 0,
              reconnectCount: 0,
              disconnectReason: 'user_stop',
            })
          );

          expect(() => client.start()).toThrow(
            'Cannot perform operation on a disposed NitroSseClient instance'
          );
          expect(() => client.stop()).toThrow(
            'Cannot perform operation on a disposed NitroSseClient instance'
          );
          expect(() => client.restart()).toThrow(
            'Cannot perform operation on a disposed NitroSseClient instance'
          );
          expect(() => client.flush()).toThrow(
            'Cannot perform operation on a disposed NitroSseClient instance'
          );
          expect(() => client.setHeaders({ a: '1' })).toThrow(
            'Cannot perform operation on a disposed NitroSseClient instance'
          );
          expect(() => client.setLastProcessedId('1')).toThrow(
            'Cannot perform operation on a disposed NitroSseClient instance'
          );
          expect(() => client.addEventListener('message', () => {})).toThrow(
            'Cannot perform operation on a disposed NitroSseClient instance'
          );
        });
      });

      it('should sanitize headers by stripping newlines, converting non-strings, and pruning null/undefined', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          const { sanitizeHeaders } = require('../NitroSseClient');
          const sanitized = sanitizeHeaders({
            'Safe-Header': 'normal-val',
            'Injected\r\nHeader': 'injected\nval',
            'Numeric': 123 as any,
            'Boolean': true as any,
            'NullVal': null as any,
            'UndefinedVal': undefined as any,
          });

          expect(sanitized).toEqual({
            'Safe-Header': 'normal-val',
            'InjectedHeader': 'injectedval',
            'Numeric': '123',
            'Boolean': 'true',
          });

          createNitroSse({
            url: TEST_URL,
            headers: {
              'Dirty\r\nKey': 'dirty\nval',
            },
          });

          expect(mockNative.setup).toHaveBeenCalledWith(
            expect.objectContaining({
              headers: {
                DirtyKey: 'dirtyval',
              },
            }),
            expect.any(Function)
          );
        });
      });

      it('should keep one header per name ignoring case, the later key winning', () => {
        jest.isolateModules(() => {
          const { sanitizeHeaders } = require('../NitroSseClient');

          expect(
            sanitizeHeaders({ authorization: 'a', Authorization: 'b' })
          ).toStrictEqual({ Authorization: 'b' });
          expect(
            sanitizeHeaders({ 'X-Tenant': 'a', 'x-tenant\r\n': 'b' })
          ).toStrictEqual({ 'x-tenant': 'b' });
          // A dropped value does not remove the earlier entry.
          expect(
            sanitizeHeaders({ 'X-Tenant': 'a', 'x-tenant': null as any })
          ).toStrictEqual({ 'X-Tenant': 'a' });
        });
      });

      it('should handle re-entrant listener additions without infinite loops', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          let nativeCb: any;
          mockNative.setup.mockImplementation((_cfg: any, cb: any) => {
            nativeCb = cb;
          });
          const client = createNitroSse({ url: TEST_URL });

          let secondListenerCalls = 0;
          const secondListener = () => {
            secondListenerCalls++;
          };

          let firstListenerCalls = 0;
          client.addEventListener('message', () => {
            firstListenerCalls++;
            client.addEventListener('message', secondListener);
          });

          nativeCb([{ type: 'message', data: 'first' }]);
          expect(firstListenerCalls).toBe(1);
          // Snapshot iteration ensures secondListener is not called in the same dispatch cycle
          expect(secondListenerCalls).toBe(0);

          nativeCb([{ type: 'message', data: 'second' }]);
          expect(firstListenerCalls).toBe(2);
          expect(secondListenerCalls).toBe(1);
        });
      });

      it('should make dispose idempotent when called multiple times', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          const client = createNitroSse({ url: TEST_URL });

          client.dispose();
          client.dispose();
          client.dispose();

          expect(mockNative.dispose).toHaveBeenCalledTimes(1);
        });
      });
    });

    describe('Defensive Programming & Creative Usage Tests', () => {
      it('should throw NitroSseModuleNotFoundError with NATIVE_MODULE_NOT_FOUND code when native module is missing', () => {
        jest.isolateModules(() => {
          (NitroModules.createHybridObject as jest.Mock).mockReturnValue(
            undefined
          );
          const {
            createNitroSse,
            NitroSseError,
            NitroSseModuleNotFoundError,
          } = require('../index');

          try {
            createNitroSse({ url: TEST_URL });
            fail('Expected createNitroSse to throw');
          } catch (err: any) {
            expect(err).toBeInstanceOf(Error);
            expect(err).toBeInstanceOf(NitroSseError);
            expect(err).toBeInstanceOf(NitroSseModuleNotFoundError);
            expect(err.code).toBe('NATIVE_MODULE_NOT_FOUND');
            expect(err.name).toBe('NitroSseModuleNotFoundError');
            expect(err.message).toContain('Native module not found');
          }
        });
      });

      it('should reject invalid config types with NitroSseValidationError and INVALID_CONFIG code', () => {
        jest.isolateModules(() => {
          const {
            createNitroSse,
            NitroSseValidationError,
          } = require('../index');
          expect(() => createNitroSse(null as any)).toThrow(
            NitroSseValidationError
          );
          expect(() => createNitroSse(undefined as any)).toThrow(
            NitroSseValidationError
          );
          expect(() => createNitroSse('http://localhost:33333' as any)).toThrow(
            NitroSseValidationError
          );
          expect(() => createNitroSse([] as any)).toThrow(
            NitroSseValidationError
          );

          try {
            createNitroSse(null as any);
          } catch (err: any) {
            expect(err.code).toBe('INVALID_CONFIG');
            expect(err.name).toBe('NitroSseValidationError');
          }
        });
      });

      it('should reject empty or whitespace-only URLs with NitroSseValidationError', () => {
        jest.isolateModules(() => {
          const {
            createNitroSse,
            NitroSseValidationError,
          } = require('../index');
          expect(() => createNitroSse({ url: '' })).toThrow(
            NitroSseValidationError
          );
          expect(() => createNitroSse({ url: '   ' })).toThrow(
            NitroSseValidationError
          );
          expect(() => createNitroSse({ url: 12345 as any })).toThrow(
            NitroSseValidationError
          );

          try {
            createNitroSse({ url: '' });
          } catch (err: any) {
            expect(err.code).toBe('INVALID_CONFIG');
            expect(err.message).toContain("'url' must be a non-empty string");
          }
        });
      });

      it('should reject dangerous or unsupported protocols in URL with NitroSseValidationError', () => {
        jest.isolateModules(() => {
          const {
            createNitroSse,
            NitroSseValidationError,
          } = require('../index');
          const dangerousUrls = [
            // eslint-disable-next-line no-script-url
            'javascript:alert(1)',
            'data:text/plain;base64,SGVsbG8=',
            'file:///etc/passwd',
            'ftp://example.com/events',
            'ws://example.com/events',
            'wss://example.com/events',
          ];

          for (const url of dangerousUrls) {
            expect(() => createNitroSse({ url })).toThrow(
              NitroSseValidationError
            );
            try {
              createNitroSse({ url });
            } catch (err: any) {
              expect(err.code).toBe('INVALID_CONFIG');
              expect(err.message).toContain('Unsupported protocol');
            }
          }
        });
      });

      it('should reject invalid HTTP methods with NitroSseValidationError', () => {
        jest.isolateModules(() => {
          const {
            createNitroSse,
            NitroSseValidationError,
          } = require('../index');
          expect(() =>
            createNitroSse({ url: TEST_URL, method: 'DELETE' as any })
          ).toThrow(NitroSseValidationError);
          expect(() =>
            createNitroSse({ url: TEST_URL, method: 'PUT' as any })
          ).toThrow(NitroSseValidationError);
          expect(() =>
            createNitroSse({ url: TEST_URL, method: 123 as any })
          ).toThrow(NitroSseValidationError);
        });
      });

      it('should reject non-function onBatch or onBeforeRequest with NitroSseValidationError', () => {
        jest.isolateModules(() => {
          const {
            createNitroSse,
            NitroSseValidationError,
          } = require('../index');

          expect(() =>
            createNitroSse({ url: TEST_URL, onBatch: 'not-a-function' as any })
          ).toThrow(NitroSseValidationError);

          expect(() =>
            createNitroSse({ url: TEST_URL, onBeforeRequest: {} as any })
          ).toThrow(NitroSseValidationError);
        });
      });

      it('should defensively sanitize onBeforeRequest headers and fall back on invalid return in NitroSseClient', async () => {
        const { createNitroSse } = require('../index');
        const warnSpy = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {});

        createNitroSse({
          url: TEST_URL,
          onBeforeRequest: async () => ({
            'Authorization\r\n': 'Bearer secret\r\n',
            'X-Good': 'val',
          }),
        });
        let passedInterceptor = mockNative.setup.mock.calls.slice(-1)[0][2];
        let res = await passedInterceptor();
        expect(res).toEqual({
          'Authorization': 'Bearer secret',
          'X-Good': 'val',
        });

        createNitroSse({
          url: TEST_URL,
          onBeforeRequest: async () => 'invalid-string' as any,
        });
        passedInterceptor = mockNative.setup.mock.calls.slice(-1)[0][2];
        res = await passedInterceptor();
        expect(res).toEqual({});
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            'onBeforeRequest returned an invalid headers value'
          ),
          'invalid-string'
        );

        warnSpy.mockRestore();
      });

      it('should defensively clamp invalid numeric bounds and warn', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          const warnSpy = jest
            .spyOn(console, 'warn')
            .mockImplementation(() => {});

          createNitroSse({
            url: TEST_URL,
            batchingIntervalMs: -50,
            maxBufferSize: -10,
            retryIntervalMs: 60000,
            maxRetryIntervalMs: 30000,
            jitterFactor: 2.5,
          });

          expect(mockNative.setup).toHaveBeenCalledWith(
            expect.objectContaining({
              batchingIntervalMs: 0,
              maxBufferSize: 1000,
              retryIntervalMs: 30000,
              maxRetryIntervalMs: 30000,
              jitterFactor: 1,
            }),
            expect.any(Function)
          );

          warnSpy.mockRestore();
        });
      });

      it('rejects the removed mock option', () => {
        jest.isolateModules(() => {
          const {
            createNitroSse,
            NitroSseValidationError,
          } = require('../index');
          let thrown: unknown;
          try {
            createNitroSse({
              url: TEST_URL,
              mock: { mode: 'replace', data: [] },
            } as any);
          } catch (error) {
            thrown = error;
          }

          expect(thrown).toBeInstanceOf(NitroSseValidationError);
          expect((thrown as any).code).toBe('INVALID_CONFIG');
          expect((thrown as Error).message).toBe(
            `[NitroSse] Invalid config: 'mock' was removed in v4. Point 'url' at a local SSE server instead (see README "Local test server").`
          );
          expect(mockNative.setup).toHaveBeenCalledTimes(0);
        });
      });

      it('should validate addEventListener parameters and throw NitroSseValidationError on bad inputs', () => {
        jest.isolateModules(() => {
          const {
            createNitroSse,
            NitroSseValidationError,
          } = require('../index');
          const client = createNitroSse({ url: TEST_URL });

          expect(() => client.addEventListener('', () => {})).toThrow(
            NitroSseValidationError
          );
          expect(() => client.addEventListener('   ', () => {})).toThrow(
            NitroSseValidationError
          );
          expect(() => client.addEventListener(null as any, () => {})).toThrow(
            NitroSseValidationError
          );
          expect(() => client.addEventListener('message', null as any)).toThrow(
            NitroSseValidationError
          );
          expect(() =>
            client.addEventListener('message', 'string' as any)
          ).toThrow(NitroSseValidationError);
        });
      });

      it('should gracefully ignore invalid removeEventListener and removeAllEventListeners inputs', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          const client = createNitroSse({ url: TEST_URL });

          expect(() =>
            client.removeEventListener(null as any, null as any)
          ).not.toThrow();
          expect(() =>
            client.removeEventListener('', (() => {}) as any)
          ).not.toThrow();
          expect(() =>
            client.removeAllEventListeners(123 as any)
          ).not.toThrow();
        });
      });

      it('should validate setLastProcessedId parameters', () => {
        jest.isolateModules(() => {
          const {
            createNitroSse,
            NitroSseValidationError,
          } = require('../index');
          const client = createNitroSse({ url: TEST_URL });

          expect(() => client.setLastProcessedId(123 as any)).toThrow(
            NitroSseValidationError
          );
        });
      });

      it('should throw NitroSseDisposedError with CLIENT_DISPOSED code on disposed instance', () => {
        jest.isolateModules(() => {
          const {
            createNitroSse,
            NitroSseError,
            NitroSseDisposedError,
          } = require('../index');
          const client = createNitroSse({ url: TEST_URL });
          client.dispose();

          try {
            client.start();
            fail('Expected client.start() to throw');
          } catch (err: any) {
            expect(err).toBeInstanceOf(Error);
            expect(err).toBeInstanceOf(NitroSseError);
            expect(err).toBeInstanceOf(NitroSseDisposedError);
            expect(err.code).toBe('CLIENT_DISPOSED');
            expect(err.name).toBe('NitroSseDisposedError');
          }

          expect(() => client.stop()).toThrow(NitroSseDisposedError);
          expect(() => client.restart()).toThrow(NitroSseDisposedError);
          expect(() => client.flush()).toThrow(NitroSseDisposedError);
          expect(() => client.setHeaders({ a: '1' })).toThrow(
            NitroSseDisposedError
          );
          expect(() => client.setLastProcessedId('1')).toThrow(
            NitroSseDisposedError
          );
          expect(() => client.addEventListener('message', () => {})).toThrow(
            NitroSseDisposedError
          );
        });
      });

      it('should discard events arriving after client is disposed', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          let nativeCb: any;
          mockNative.setup.mockImplementation((_cfg: any, cb: any) => {
            nativeCb = cb;
          });

          const onBatch = jest.fn();
          const messageListener = jest.fn();
          const client = createNitroSse({ url: TEST_URL, onBatch });
          client.addEventListener('message', messageListener);

          client.dispose();

          // Late callback arriving after dispose
          nativeCb([{ type: 'message', data: 'too late' }]);

          expect(onBatch).not.toHaveBeenCalled();
          expect(messageListener).not.toHaveBeenCalled();
        });
      });

      it('should normalize uppercase POST/GET to lowercase post/get for JSI converter compatibility', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          createNitroSse({
            url: TEST_URL,
            method: 'POST' as any,
          });

          expect(mockNative.setup).toHaveBeenCalledWith(
            expect.objectContaining({
              method: 'post',
            }),
            expect.any(Function)
          );

          createNitroSse({
            url: TEST_URL,
            method: 'GET' as any,
          });

          expect(mockNative.setup).toHaveBeenLastCalledWith(
            expect.objectContaining({
              method: 'get',
            }),
            expect.any(Function)
          );
        });
      });

      it('should reject non-object headers with NitroSseValidationError in createNitroSse()', () => {
        jest.isolateModules(() => {
          const {
            createNitroSse,
            NitroSseValidationError,
          } = require('../index');

          expect(() =>
            createNitroSse({
              url: TEST_URL,
              headers: 'Bearer token' as any,
            })
          ).toThrow(NitroSseValidationError);

          expect(() =>
            createNitroSse({
              url: TEST_URL,
              headers: ['Authorization', 'Bearer token'] as any,
            })
          ).toThrow(NitroSseValidationError);
        });
      });

      it('should clamp invalid connectionTimeoutMs and readTimeoutMs to safe defaults and warn', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          const warnSpy = jest
            .spyOn(console, 'warn')
            .mockImplementation(() => {});

          createNitroSse({
            url: TEST_URL,
            connectionTimeoutMs: -100,
            readTimeoutMs: 0,
          });

          expect(mockNative.setup).toHaveBeenCalledWith(
            expect.objectContaining({
              connectionTimeoutMs: 15000,
              readTimeoutMs: 300000,
            }),
            expect.any(Function)
          );

          warnSpy.mockRestore();
        });
      });

      it.each([
        [-5, 10000, true],
        [NaN, 10000, true],
        [0, 0, false],
      ])(
        'should normalize minStableConnectionMs %p to %p (warns: %p)',
        (input, expected, warns) => {
          const { validateConfig } = require('../NitroSseClient');
          const warnSpy = jest
            .spyOn(console, 'warn')
            .mockImplementation(() => {});

          expect(
            validateConfig({ url: TEST_URL, minStableConnectionMs: input })
              .minStableConnectionMs
          ).toBe(expected);
          expect(warnSpy.mock.calls).toEqual(
            warns
              ? [
                  [
                    `[NitroSse] Invalid minStableConnectionMs (${input}). Resetting to default 10000.`,
                  ],
                ]
              : []
          );

          warnSpy.mockRestore();
        }
      );

      it('should emit security warning when credential headers are sent over unencrypted HTTP (non-loopback)', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          const warnSpy = jest
            .spyOn(console, 'warn')
            .mockImplementation(() => {});

          // Insecure HTTP with credential header -> should warn
          createNitroSse({
            url: 'http://api.example.com/events',
            headers: {
              Authorization: 'Bearer secret-token',
            },
          });
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining(
              '[NitroSse] Security Warning: Sensitive credential header(s) detected'
            )
          );

          warnSpy.mockClear();

          // HTTPS with credential header -> should NOT warn
          createNitroSse({
            url: 'https://api.example.com/events',
            headers: {
              Authorization: 'Bearer secret-token',
            },
          });
          expect(warnSpy).not.toHaveBeenCalled();

          // Loopback HTTP with credential header -> should NOT warn
          createNitroSse({
            url: 'http://localhost:33333/events',
            headers: {
              Authorization: 'Bearer secret-token',
            },
          });
          expect(warnSpy).not.toHaveBeenCalled();

          // Issue 6: Android Emulator loopback HTTP (10.0.2.2 & 10.0.3.3) -> should NOT warn
          createNitroSse({
            url: 'http://10.0.2.2:3000/events',
            headers: {
              Authorization: 'Bearer secret-token',
            },
          });
          expect(warnSpy).not.toHaveBeenCalled();

          createNitroSse({
            url: 'http://10.0.3.3:8080/events',
            headers: {
              Authorization: 'Bearer secret-token',
            },
          });
          expect(warnSpy).not.toHaveBeenCalled();

          // setHeaders with credentials over insecure HTTP -> should warn
          const client = createNitroSse({
            url: 'http://api.insecure.com/events',
          });
          warnSpy.mockClear();
          client.setHeaders({
            Cookie: 'session=xyz',
          });
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining(
              '[NitroSse] Security Warning: Sensitive credential header(s) detected'
            )
          );

          warnSpy.mockRestore();
        });
      });

      it('Issue 2: should emit close event to addEventListener("close") when native emits state closed', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          const NitroSseModule = createNitroSse({ url: TEST_URL });
          const closeListener = jest.fn();
          NitroSseModule.addEventListener('close', closeListener);

          const nativeCallback = mockNative.setup.mock.calls[0][1];

          nativeCallback([{ type: 'state', state: 'closed' }]);

          expect(closeListener).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'close' })
          );
        });
      });

      it('should warn once per consecutive identical unhandled error in DEV and reset on open or new error', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          const warnSpy = jest
            .spyOn(console, 'warn')
            .mockImplementation(() => {});
          const errorSpy = jest
            .spyOn(console, 'error')
            .mockImplementation(() => {});

          createNitroSse({ url: TEST_URL });
          const nativeCallback = mockNative.setup.mock.calls[0][1];

          const netErr = {
            type: 'error',
            message: 'Connection lost',
            statusCode: 503,
            data: '{"secret":"token-leak"}',
          };
          nativeCallback([netErr]);
          nativeCallback([netErr]);
          expect(warnSpy).toHaveBeenCalledTimes(1);
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('[NitroSse] Unhandled SSE error:'),
            {
              type: 'error',
              statusCode: 503,
              message: 'Connection lost',
              retry: undefined,
              hasData: true,
              dataLength: netErr.data.length,
            }
          );
          expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(
            'token-leak'
          );
          expect(errorSpy).not.toHaveBeenCalled();

          // Distinct error signature should warn again
          nativeCallback([
            { type: 'error', message: 'Timeout', statusCode: 408 },
          ]);
          expect(warnSpy).toHaveBeenCalledTimes(2);

          // Recovery via open resets deduplication
          nativeCallback([{ type: 'open', statusCode: 200 }]);
          nativeCallback([
            { type: 'error', message: 'Timeout', statusCode: 408 },
          ]);
          expect(warnSpy).toHaveBeenCalledTimes(3);

          warnSpy.mockRestore();
          errorSpy.mockRestore();
        });
      });

      it('should not warn on error events when error listener or onBatch is attached, or when __DEV__ is false', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          const warnSpy = jest
            .spyOn(console, 'warn')
            .mockImplementation(() => {});

          const clientWithListener = createNitroSse({ url: TEST_URL });
          clientWithListener.addEventListener('error', jest.fn());
          const cb1 = mockNative.setup.mock.calls[0][1];
          cb1([{ type: 'error', message: 'Handled error', statusCode: 500 }]);
          expect(warnSpy).not.toHaveBeenCalled();

          createNitroSse({ url: TEST_URL, onBatch: jest.fn() });
          const cb2 = mockNative.setup.mock.calls[1][1];
          cb2([
            { type: 'error', message: 'Handled by onBatch', statusCode: 500 },
          ]);
          expect(warnSpy).not.toHaveBeenCalled();

          const originalDev = (global as any).__DEV__;
          (global as any).__DEV__ = false;
          try {
            createNitroSse({ url: TEST_URL });
            const cb3 = mockNative.setup.mock.calls[2][1];
            cb3([{ type: 'error', message: 'Prod error', statusCode: 500 }]);
            expect(warnSpy).not.toHaveBeenCalled();
          } finally {
            (global as any).__DEV__ = originalDev;
          }

          warnSpy.mockRestore();
        });
      });

      it('should suppress console.debug in createNitroSse when __DEV__ is false', () => {
        const originalDev = (global as any).__DEV__;
        (global as any).__DEV__ = false;
        try {
          jest.isolateModules(() => {
            const debugSpy = jest
              .spyOn(console, 'debug')
              .mockImplementation(() => {});
            (NitroModules.createHybridObject as jest.Mock).mockImplementation(
              () => {
                throw new Error('Test Error');
              }
            );
            try {
              const { createNitroSse } = require('../index');
              createNitroSse({ url: TEST_URL });
            } catch {
              // Ignore expected module not found error
            }
            expect(debugSpy).not.toHaveBeenCalled();
            debugSpy.mockRestore();
          });
        } finally {
          (global as any).__DEV__ = originalDev;
        }
      });

      it('should emit insecure credential warning from onBeforeRequest only once per client', async () => {
        const { createNitroSse } = require('../index');
        const warnSpy = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {});

        createNitroSse({
          url: 'http://api.example.com/events',
          onBeforeRequest: async () => ({
            Authorization: 'Bearer dynamic-token',
          }),
        });

        const interceptor = mockNative.setup.mock.calls.slice(-1)[0][2];
        await interceptor();
        await interceptor();

        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('[NitroSse] Security Warning:')
        );

        warnSpy.mockRestore();
      });

      it('should warn in DEV when retryIntervalMs or maxRetryIntervalMs is below the 1000ms reconnect floor without mutating config', () => {
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          const warnSpy = jest
            .spyOn(console, 'warn')
            .mockImplementation(() => {});

          createNitroSse({
            url: TEST_URL,
            retryIntervalMs: 200,
          });
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('1000ms minimum reconnect floor')
          );
          expect(mockNative.setup).toHaveBeenLastCalledWith(
            expect.objectContaining({ retryIntervalMs: 200 }),
            expect.any(Function)
          );

          warnSpy.mockClear();

          createNitroSse({
            url: TEST_URL,
            maxRetryIntervalMs: 500,
          });
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('maxRetryIntervalMs (500ms)')
          );

          warnSpy.mockClear();

          createNitroSse({
            url: TEST_URL,
            retryIntervalMs: 1000,
            maxRetryIntervalMs: 5000,
          });
          expect(warnSpy).not.toHaveBeenCalled();

          const originalDev = (global as any).__DEV__;
          (global as any).__DEV__ = false;
          try {
            createNitroSse({
              url: TEST_URL,
              retryIntervalMs: 200,
            });
            expect(warnSpy).not.toHaveBeenCalled();
          } finally {
            (global as any).__DEV__ = originalDev;
          }

          warnSpy.mockRestore();
        });
      });
    });

    it('should still warn on insecure credentials if first interceptor call had no auth header and second did', async () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        let client: any;
        let intercepted: (() => Promise<Record<string, string>>) | undefined;
        jest.isolateModules(() => {
          const { createNitroSse } = require('../index');
          const {
            NitroModules: IsolatedNitro,
          } = require('react-native-nitro-modules');
          (IsolatedNitro.createHybridObject as jest.Mock).mockReturnValueOnce({
            setup: jest.fn((_cfg, _cb, onBeforeRequest) => {
              intercepted = onBeforeRequest;
            }),
            start: jest.fn(),
            stop: jest.fn(),
            restart: jest.fn(),
            flush: jest.fn(),
            setHeaders: jest.fn(),
            setLastProcessedId: jest.fn(),
            getState: jest.fn().mockReturnValue('idle'),
            getStats: jest.fn(),
            dispose: jest.fn(),
          });

          let attempt = 0;
          client = createNitroSse({
            url: 'http://api.example.com/events',
            onBeforeRequest: async () =>
              attempt++ === 0 ? {} : { Authorization: 'Bearer secret' },
          });
        });

        await intercepted!();
        expect(warnSpy).not.toHaveBeenCalled();

        await intercepted!();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Sensitive credential header(s) detected')
        );
        client.dispose();
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});

const makeFakeDriver = () => ({
  setDispatchEvents: jest.fn(),
  setup: jest.fn(),
  start: jest.fn(),
  stop: jest.fn(),
  restart: jest.fn(),
  flush: jest.fn(),
  getStats: jest.fn(),
  getState: jest.fn(() => 'idle'),
  setHeaders: jest.fn(),
  setHeartbeatEventsEnabled: jest.fn(),
  setLastProcessedId: jest.fn(),
  dispose: jest.fn(),
});

describe('NitroSseClient driver wiring', () => {
  it('registers its dispatcher on the driver', () => {
    const { NitroSseClient } = require('../NitroSseClient');
    const fakeDriver = makeFakeDriver();
    const client = new NitroSseClient(fakeDriver, { url: TEST_URL });

    expect(fakeDriver.setDispatchEvents).toHaveBeenCalledTimes(1);
    expect(fakeDriver.setDispatchEvents.mock.calls[0]![0]).toEqual(
      expect.any(Function)
    );
    expect(fakeDriver.setup).toHaveBeenCalledTimes(1);
    expect(
      fakeDriver.setDispatchEvents.mock.invocationCallOrder[0]!
    ).toBeLessThan(fakeDriver.setup.mock.invocationCallOrder[0]!);
    client.dispose();
  });
});

describe('Last-Event-ID session semantics', () => {
  let fakeDriver: ReturnType<typeof makeFakeDriver>;
  let client: any;

  beforeEach(() => {
    const { NitroSseClient } = require('../NitroSseClient');
    fakeDriver = makeFakeDriver();
    client = new NitroSseClient(fakeDriver, { url: TEST_URL });
  });

  afterEach(() => {
    client.dispose();
  });

  test('setLastProcessedId goes straight to the driver', () => {
    client.setLastProcessedId('5');
    expect(fakeDriver.setLastProcessedId).toHaveBeenCalledTimes(1);
    expect(fakeDriver.setLastProcessedId).toHaveBeenCalledWith('5');
  });
});

describe('NitroSseClient dispose re-entrancy & autoParseJSON shape', () => {
  test('stops notifying remaining listeners in _emit when a listener calls dispose()', () => {
    const { NitroSseClient } = require('../NitroSseClient');
    let sink: ((events: any[]) => void) | undefined;
    const fakeDriver = makeFakeDriver();
    fakeDriver.setDispatchEvents.mockImplementation((fn: any) => {
      sink = fn;
    });
    const client = new NitroSseClient(fakeDriver, { url: TEST_URL });
    const secondListener = jest.fn();
    client.addEventListener('message', () => {
      client.dispose();
    });
    client.addEventListener('message', secondListener);

    sink?.([{ type: 'message', data: 'a' }]);

    expect(secondListener).not.toHaveBeenCalled();
  });

  test('stops batch dispatch and emits no false unhandled error warning when onBatch calls dispose()', () => {
    const { NitroSseClient } = require('../NitroSseClient');
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    let sink: ((events: any[]) => void) | undefined;
    const fakeDriver = makeFakeDriver();
    fakeDriver.setDispatchEvents.mockImplementation((fn: any) => {
      sink = fn;
    });
    const errorListener = jest.fn();
    const client = new NitroSseClient(fakeDriver, {
      url: TEST_URL,
      onBatch: () => {
        client.dispose();
      },
    });
    client.addEventListener('error', errorListener);

    sink?.([{ type: 'error', message: 'boom', reason: 'network_error' }]);

    expect(errorListener).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  test('does not attach a parsedData key when autoParseJSON fails to parse', () => {
    const { NitroSseClient } = require('../NitroSseClient');
    let sink: ((events: any[]) => void) | undefined;
    const fakeDriver = makeFakeDriver();
    fakeDriver.setDispatchEvents.mockImplementation((fn: any) => {
      sink = fn;
    });
    const client = new NitroSseClient(fakeDriver, {
      url: TEST_URL,
      autoParseJSON: true,
    });
    let received: any;
    client.addEventListener('message', (e: any) => {
      received = e;
    });

    sink?.([{ type: 'message', data: 'not json' }]);

    expect(received.parsedData).toBeUndefined();
    expect('parsedData' in received).toBe(false);
    client.dispose();
  });
});

describe('public export surface', () => {
  // Explicit extensions: the Jest preset resolves '../index' to index.native.ts.
  // Literal require() paths keep `jest --findRelatedTests` aware of each entry.
  it.each([
    ['../index.ts', () => require('../index.ts')],
    ['../index.native.ts', () => require('../index.native.ts')],
    ['../index.web.ts', () => require('../index.web.ts')],
  ])('%s exports only the public API', (_entry, load) => {
    expect(Object.keys(load()).sort()).toEqual([
      'NitroSseDisposedError',
      'NitroSseError',
      'NitroSseModuleNotFoundError',
      'NitroSseValidationError',
      'createNitroSse',
      'useNitroSse',
    ]);
  });
});
