import type { DesignAgentDelivery, DesignAgentGateway } from '../../../src/main/artifacts/design-agent-send';

/** A project with no Design agent set: what every MCP server test that is not about one runs against. */
export const noDesignAgent: DesignAgentGateway = {
  isSet: () => false,
  refusal: () => 'No Design agent is set.',
  isUp: () => false,
  deliver: () => Promise.reject(new Error('This test set no Design agent.')),
  liveSession: () => null,
  arriving: () => false,
};

/** What a fake gateway was asked, and the switches a test turns. */
export interface FakeDesignAgent {
  gateway: DesignAgentGateway;
  /** Every message handed to `deliver`, in order. */
  delivered: Array<{ projectId: string; taskId: string; message: string }>;
  /** How many times a delivery was recorded as landed. */
  landed: number;
}

/**
 * A Design agent that is set, with the session it would deliver into. `up` says whether it is
 * running now. `refusal` is the sentence a To Do or Done task gets. `startFails` rejects the
 * delivery the way a start that cannot run does. `text` is what the real gateway builds around the
 * message: here a fixed prefix, so a test sees the payload and the sender's own words apart.
 */
export function fakeDesignAgent(options: {
  up?: boolean;
  /** Whether Settings names a Design agent. Set unless a test says otherwise. */
  set?: boolean;
  refusal?: string | null;
  startFails?: Error;
  sessionId?: string;
} = {}): FakeDesignAgent {
  const fake: FakeDesignAgent = {
    delivered: [],
    landed: 0,
    gateway: {
      isSet: () => options.set ?? true,
      refusal: () => (options.set === false ? 'No Design agent is set.' : options.refusal ?? null),
      isUp: () => options.up ?? false,
      deliver: async (target, paste) => {
        fake.delivered.push(target);
        if (options.startFails) throw options.startFails;
        const delivery: DesignAgentDelivery = {
          sessionId: options.sessionId ?? 'design-session',
          text: `[guide]\n\n${target.message}`,
          landed: () => { fake.landed += 1; },
        };
        return paste(delivery);
      },
      liveSession: () => (options.up ? options.sessionId ?? 'design-session' : null),
      arriving: () => false,
    },
  };
  return fake;
}
