import type {
  SseClient,
  SseEvent,
  SseEventReason,
  SseMessageEvent,
  SseState,
} from '../SseInterface';

const expectType = <T>(_value: T): void => {};

/** Checked by `yarn typecheck`; never called. */
export function typeChecks(
  e: SseEvent<{ price: number }>,
  client: SseClient,
  dynamicName: string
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
}

describe('SseEvent types', () => {
  it('are checked by yarn typecheck', () => {
    expect(typeof typeChecks === 'function').toBe(true);
  });
});
