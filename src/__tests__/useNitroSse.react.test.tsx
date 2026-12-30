import {
  act,
  StrictMode,
  useEffect,
  type ReactElement,
  type ReactNode,
} from 'react';
import { FetchSseDriver } from '../FetchSseDriver';
import { NitroSseClient } from '../NitroSseClient';
import type { SseDriver } from '../SseDriver';
import type { SseClientOptions, SseEvent, SseState } from '../SseInterface';
import {
  createUseNitroSse,
  type UseNitroSseOptions,
  type UseNitroSseReturn,
} from '../useNitroSse';

/**
 * Runs the hook in React Native's own renderer, for what the hand-written harness in `useNitroSse.test.tsx`
 * cannot show: effect order, batched state updates, StrictMode. The native UI side is stubbed; the components
 * render nothing.
 */
jest.mock('react-native/src/private/webapis/dom/nodes/specs/NativeDOM', () => ({
  __esModule: true,
  default: { linkRootNode: () => null },
}));

const globals = globalThis as Record<string, unknown>;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.nativeFabricUIManager = new Proxy(
  {},
  { get: (_, name) => () => name === 'createChildSet' ? [] : null }
);
const renderer: {
  render(
    element: ReactElement,
    rootTag: number,
    callback: null,
    concurrentRoot: boolean
  ): void;
  stopSurface(rootTag: number): void;
  // The top-level import has no renderer
  // eslint-disable-next-line @react-native/no-deep-imports
} = require('react-native/Libraries/Renderer/implementations/ReactFabric-dev');

const TEST_URL = 'http://localhost:33333/events';

class FakeDriver implements SseDriver {
  state: SseState = 'idle';
  isDisposed = false;
  heartbeatEventsEnabled = false;
  headers: Record<string, string> | undefined;

  constructor(
    config: SseClientOptions,
    private readonly dispatch: (events: SseEvent[]) => void
  ) {
    this.headers = config.headers;
  }

  private enter(state: SseState): void {
    this.state = state;
    this.dispatch([{ type: 'state', state }]);
  }

  start = () => this.enter('connecting');
  stop = () => this.enter('closed');
  restart = () => this.enter('reconnecting');
  flush = () => {};
  getStats = () => ({} as ReturnType<SseDriver['getStats']>);
  getState = () => this.state;
  setLastProcessedId = () => {};
  setHeaders = (headers: Record<string, string>) => {
    this.headers = headers;
  };
  setHeartbeatEventsEnabled = (enabled: boolean) => {
    this.heartbeatEventsEnabled = enabled;
  };
  dispose = () => {
    this.isDisposed = true;
  };
}

describe('useNitroSse in React', () => {
  let rootTag = 1;
  let drivers: FakeDriver[];
  let result: UseNitroSseReturn;

  const useFakeSse = createUseNitroSse(
    (options) =>
      new NitroSseClient((config, dispatch) => {
        const driver = new FakeDriver(config, dispatch);
        drivers.push(driver);
        return driver;
      }, options)
  );

  function Stream({
    options,
    children,
  }: {
    options: UseNitroSseOptions;
    children?: (sse: UseNitroSseReturn) => ReactNode;
  }) {
    const sse = useFakeSse(options);
    useEffect(() => {
      result = sse;
    });
    return children?.(sse);
  }

  async function render(element: ReactElement): Promise<void> {
    await act(async () => renderer.render(element, rootTag, null, true));
  }

  async function unmount(): Promise<void> {
    await act(async () => renderer.stopSurface(rootTag));
  }

  const liveDrivers = () => drivers.filter((driver) => !driver.isDisposed);

  beforeEach(() => {
    rootTag += 10; // React Native root tags end in 1
    drivers = [];
  });

  afterEach(async () => {
    await unmount();
    jest.restoreAllMocks();
  });

  it('publishes the client and its state, and disposes it on unmount', async () => {
    await render(<Stream options={{ url: TEST_URL }} />);
    expect(result.isReady).toBe(true);
    expect(result.state).toBe('connecting');

    await unmount();
    expect(drivers).toHaveLength(1);
    expect(liveDrivers()).toHaveLength(0);
  });

  it('keeps one live client under StrictMode', async () => {
    await render(
      <StrictMode>
        <Stream options={{ url: TEST_URL, onHeartbeat: () => {} }} />
      </StrictMode>
    );

    expect(drivers).toHaveLength(2);
    expect(liveDrivers()).toHaveLength(1);
    expect(liveDrivers()[0]?.heartbeatEventsEnabled).toBe(true);
    expect(result.state).toBe('connecting');
  });

  it('does not re-create the client for options that are equal by value', async () => {
    const createOptions = (): UseNitroSseOptions => ({
      url: TEST_URL,
      headers: { A: '1' },
      onMessage: () => {},
      onBeforeRequest: async () => ({}),
      events: {},
    });
    await render(<Stream options={createOptions()} />);
    const first = result;
    await render(<Stream options={createOptions()} />);

    expect(drivers).toHaveLength(1);
    expect(result.client).toBe(first.client);
    expect(result.setHeaders).toBe(first.setHeaders);
  });

  it('applies setHeaders() called while there is no url to the client created later', async () => {
    await render(<Stream options={{ url: '' }} />);
    await act(async () => result.setHeaders({ Authorization: 'token' }));
    await render(<Stream options={{ url: TEST_URL }} />);

    expect(drivers[0]?.headers).toEqual({ Authorization: 'token' });
  });

  it('applies setHeaders() called from a child effect during mount', async () => {
    function Child({ sse }: { sse: UseNitroSseReturn }) {
      const { setHeaders } = sse;
      useEffect(() => setHeaders({ Authorization: 'child' }), [setHeaders]);
      return null;
    }
    await render(
      <Stream options={{ url: TEST_URL, headers: { Authorization: 'option' } }}>
        {(sse) => <Child sse={sse} />}
      </Stream>
    );

    expect(drivers[0]?.headers).toEqual({ Authorization: 'child' });
  });

  it('retries a failed client creation when setHeaders() replaces the headers', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const headers = 'Bearer token' as unknown as Record<string, string>;
    await render(<Stream options={{ url: TEST_URL, headers }} />);
    expect(result.reason).toBe('invalid_config');

    await act(async () => result.setHeaders({ Authorization: 'token' }));
    expect(drivers[0]?.headers).toEqual({ Authorization: 'token' });
    expect(result.state).toBe('connecting');
    expect(result.reason).toBeUndefined();
  });

  it.each(['onError', 'onStateChange'] as const)(
    'retries only once when %s keeps calling setHeaders() for a creation that cannot succeed',
    async (callback) => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const failures = jest.fn(() => {
        // Without a limit in the hook this would recurse until the stack overflows
        if (failures.mock.calls.length < 20) result.setHeaders({ A: '1' });
      });
      await render(<Stream options={{ url: '' }} />);
      await render(
        <Stream
          options={{ url: 'ws://localhost/events', [callback]: failures }}
        />
      );

      expect(failures).toHaveBeenCalledTimes(2);
      expect(result.state).toBe('failed');
      expect(drivers).toHaveLength(0);
    }
  );

  it('reports the failure before the retry when onError replaces the headers', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const headers = 'Bearer token' as unknown as Record<string, string>;
    const states: SseState[] = [];
    const callbacks = {
      onError: () => result.setHeaders({ Authorization: 'token' }),
      onStateChange: (state: SseState) => states.push(state),
    };
    await render(<Stream options={{ url: '', headers, ...callbacks }} />);
    await render(<Stream options={{ url: TEST_URL, headers, ...callbacks }} />);

    expect(states).toEqual(['failed', 'connecting']);
    expect(drivers).toHaveLength(1);
    expect(drivers[0]?.headers).toEqual({ Authorization: 'token' });
    expect(result.state).toBe('connecting');
    expect(result.reason).toBeUndefined();
  });

  it('can still retry after console.error threw while a failure was reported', async () => {
    jest.spyOn(console, 'error').mockImplementation((message) => {
      if (String(message).includes('error in onError')) throw new Error('log');
    });
    const onError = jest.fn();
    await render(
      <Stream options={{ url: 'ws://localhost/events', onError }} />
    );
    onError.mockImplementationOnce(() => {
      throw new Error('callback');
    });
    expect(() => result.setHeaders({ A: '1' })).toThrow('log');

    await act(async () => result.setHeaders({ A: '2' }));
    expect(onError).toHaveBeenCalledTimes(3);
  });

  it('does not create a client when setHeaders() is called after unmount', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const headers = 'Bearer token' as unknown as Record<string, string>;
    await render(<Stream options={{ url: TEST_URL, headers }} />);
    await unmount();
    result.setHeaders({ Authorization: 'token' });

    expect(drivers).toHaveLength(0);
  });

  describe('with the Web driver', () => {
    const originalFetch = globalThis.fetch;
    const useWebSse = createUseNitroSse(
      (options) =>
        new NitroSseClient((...args) => new FetchSseDriver(...args), options)
    );

    function WebStream({ onError }: { onError?: () => void }) {
      const sse = useWebSse({ url: TEST_URL, onError: onError ?? (() => {}) });
      useEffect(() => {
        result = sse;
      });
      return null;
    }

    beforeEach(() => {
      globalThis.fetch = jest
        .fn()
        .mockRejectedValueOnce(new TypeError('network'))
        .mockReturnValue(new Promise(() => {}));
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it('clears the reason when onError restarts the stream', async () => {
      await render(<WebStream onError={() => result.restart()} />);

      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      expect(result.state).toBe('reconnecting');
      expect(result.reason).toBeUndefined();
    });

    it('exposes the scheduled retry until the stream leaves reconnecting', async () => {
      await render(<WebStream />);
      expect(result.attempt).toBe(1);
      expect(result.retryDelayMs).toBeGreaterThanOrEqual(1000);
      await act(async () => result.stop());

      expect(result.state).toBe('closed');
      expect(result.attempt).toBeUndefined();
      expect(result.retryDelayMs).toBeUndefined();
    });

    it('passes the request context to onBeforeRequest', async () => {
      const onBeforeRequest = jest.fn().mockResolvedValue({});
      function InterceptedStream() {
        useWebSse({ url: TEST_URL, onBeforeRequest });
        return null;
      }
      await render(<InterceptedStream />);

      expect(onBeforeRequest).toHaveBeenCalledWith({ attempt: 0 });
    });

    it('clears the reason when the returned client is restarted', async () => {
      await render(<WebStream />);
      expect(result.reason).toBe('network_error');
      await act(async () => result.client?.restart());

      expect(result.state).toBe('reconnecting');
      expect(result.reason).toBeUndefined();
    });
  });
});
