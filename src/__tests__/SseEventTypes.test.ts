import type {
  SseClient,
  SseEvent,
  SseEventReason,
  SseEventType,
  SseMessageEvent,
  SseState,
} from '../SseInterface';

const expectType = <T>(_value: T): void => {};

/** Checked by `yarn typecheck`; never called. */
export function typeChecks(
  e: SseEvent<{ price: number }>,
  client: SseClient,
  dynamicName: string,
  eventType: SseEventType
): void {
  if (e.type === 'message') {
    expectType<string>(e.data);
    expectType<{ price: number } | undefined>(e.parsedData);
    // @ts-expect-error message events carry no statusCode
    expectType<unknown>(e.statusCode);
  }
  if (e.type === 'error') {
    expectType<SseEventReason>(e.reason);
    expectType<string>(e.message);
    // @ts-expect-error error events carry no parsedData
    expectType<unknown>(e.parsedData);
  }
  if (e.type === 'state') expectType<SseState>(e.state);
  if (e.type === 'open') expectType<number>(e.statusCode);

  client.addEventListener('error', (ev) =>
    expectType<SseEventReason>(ev.reason)
  );
  client.addEventListener('state', (ev) => expectType<SseState>(ev.state));
  client.addEventListener<{ price: number }>('price', (ev) =>
    expectType<string>(ev.data)
  );

  // A lifecycle name takes a lifecycle listener: a message listener under it would never get `data`
  const onServerEvent = (ev: SseMessageEvent): void =>
    expectType<string>(ev.data);
  client.addEventListener('price', onServerEvent);
  client.removeEventListener('price', onServerEvent);
  // @ts-expect-error 'error' listeners receive SseErrorEvent
  client.addEventListener('error', onServerEvent);
  // @ts-expect-error surrounding whitespace still trims to lifecycle name 'error'
  client.addEventListener(' error ', onServerEvent);
  // @ts-expect-error tabs and line breaks are trimmed too
  client.addEventListener('\terror\n', onServerEvent);
  // Whitespace around an ordinary name is fine
  client.addEventListener(' price\t', onServerEvent);
  // @ts-expect-error 'state' listeners receive SseStateEvent
  client.removeEventListener('state', onServerEvent);
  // A name known only at run time cannot be checked and is accepted
  client.addEventListener(dynamicName, onServerEvent);
  client.removeEventListener(dynamicName, onServerEvent);

  // A name that may be a lifecycle name takes a listener for every event, which narrows by `type`
  const onAnyEvent = (ev: SseEvent): void => expectType<string>(ev.type);
  for (const name of ['open', 'message', 'error'] as const) {
    client.addEventListener(name, (ev) => {
      // @ts-expect-error an 'open' event has no data
      expectType<string>(ev.data);
      if (ev.type === 'message') expectType<string>(ev.data);
    });
    client.addEventListener(name, onAnyEvent);
    client.removeEventListener(name, onAnyEvent);
    // @ts-expect-error `name` can be 'open' or 'error'
    client.addEventListener(name, onServerEvent);
    // @ts-expect-error `name` can be 'open' or 'error'
    client.removeEventListener(name, onServerEvent);
  }
  client.addEventListener(eventType, onAnyEvent);
  // @ts-expect-error an SseEventType can be a lifecycle name
  client.addEventListener(eventType, onServerEvent);
  // @ts-expect-error one lifecycle name in the union is enough
  client.addEventListener(eventType as 'error' | 'price', onServerEvent);
  // Without a lifecycle name, a union keeps the message listener
  client.addEventListener(eventType as 'message' | 'price', onServerEvent);

  // Listeners of different kinds can be removed together
  expectType<Array<() => void>>([
    client.addEventListener('state', (ev) => ev.retryDelayMs),
    client.addEventListener('price', onServerEvent),
    client.addEventListener(eventType, onAnyEvent),
  ]);
}

describe('SseEvent types', () => {
  it('are checked by yarn typecheck', () => {
    expect(typeof typeChecks === 'function').toBe(true);
  });
});
