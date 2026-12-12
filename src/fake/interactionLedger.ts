/**
 * Tracks the lifecycle of a single interaction (command, button, modal) against Discord's official rules.
 *
 * Rules (`interactions.*` in `rules/catalog.json`):
 * - The initial response must be sent within 3 seconds of receiving the event; after that the token is invalid.
 * - The initial response can be sent only once.
 * - The token can be used for followup messages and response edits for 15 minutes only.
 *
 * It also records any other REST requests the bot sends before its initial response, attributed to that
 * interaction. The fake server answers instantly, but real Discord takes hundreds of milliseconds per request
 * and can make you wait seconds when rate limited, so handlers that make requests before responding can blow
 * the 3-second deadline. Requests are attributed to an interaction by the async context that handles it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export const INITIAL_RESPONSE_DEADLINE_MS = 3_000;
export const INTERACTION_TOKEN_LIFETIME_MS = 15 * 60_000;

export interface InteractionLife {
    token: string;
    /** What the user did (`/settings`, `component settings_toggle`). Used in reports. */
    label: string;
    dispatchedAt: number;
    acknowledgedAt: number | null;
    /** Other requests the bot sent before its initial response (`GET /guilds/{guild_id}/members/{user_id}`). */
    preAckRequests: string[];
    /** Whether the initial response was rejected for arriving after 3 seconds. */
    missedDeadline: boolean;
    /** Requests sent with the token after its 15 minutes were up. */
    expiredTokenRequests: string[];
}

export type AcknowledgeResult = 'ok' | 'unknown' | 'duplicate' | 'late';
export type TokenUseResult = 'ok' | 'unknown' | 'invalidated' | 'expired';

export interface InteractionFinding {
    kind: 'missed-deadline' | 'never-acknowledged' | 'expired-token' | 'request-before-response';
    /** What the user did. */
    interaction: string;
    detail: string;
}

export class InteractionLedger {
    private readonly context = new AsyncLocalStorage<{ token: string }>();
    private readonly lives = new Map<string, InteractionLife>();

    /**
     * Assumed time (ms) a single request takes on real Discord. When checking the initial-response deadline,
     * each request sent before the response counts as this much elapsed time (nothing actually waits).
     * 0 means only real elapsed time counts.
     */
    assumedRequestLatencyMs = 0;

    constructor(private readonly now: () => number) {}

    open(token: string, label: string): void {
        this.lives.set(token, {
            token,
            label,
            dispatchedAt: this.now(),
            acknowledgedAt: null,
            preAckRequests: [],
            missedDeadline: false,
            expiredTokenRequests: [],
        });
    }

    /** Requests sent inside `deliver`, and in any async work it starts, are attributed to this interaction. */
    deliver<T>(token: string, deliver: () => T): T {
        return this.context.run({ token }, deliver);
    }

    get(token: string): InteractionLife | undefined {
        return this.lives.get(token);
    }

    all(): InteractionLife[] {
        return [...this.lives.values()];
    }

    /**
     * Records one REST request from the bot. If it was sent while handling an interaction that has not yet been
     * acknowledged, it is a "pre-response request". The interaction's own initial response (a request with the
     * same `ownToken`) does not count.
     */
    noteRequest(operation: string, ownToken: string | null): void {
        const origin = this.context.getStore();
        if (!origin || origin.token === ownToken) return;
        const life = this.lives.get(origin.token);
        if (!life || life.acknowledgedAt !== null || life.missedDeadline) return;
        life.preAckRequests.push(operation);
    }

    /** Time this interaction counts as having used so far (real time + assumed latency of pre-response requests). */
    elapsed(life: InteractionLife): number {
        return (
            this.now() -
            life.dispatchedAt +
            life.preAckRequests.length * this.assumedRequestLatencyMs
        );
    }

    acknowledge(token: string): AcknowledgeResult {
        const life = this.lives.get(token);
        if (!life || life.missedDeadline) return 'unknown';
        if (life.acknowledgedAt !== null) return 'duplicate';
        if (this.elapsed(life) > INITIAL_RESPONSE_DEADLINE_MS) {
            life.missedDeadline = true;
            return 'late';
        }
        life.acknowledgedAt = this.now();
        return 'ok';
    }

    /** Whether the token can still be used for followup messages and response edits. */
    useToken(token: string, operation: string): TokenUseResult {
        const life = this.lives.get(token);
        if (!life) return 'unknown';
        if (life.missedDeadline) return 'invalidated';
        if (this.now() - life.dispatchedAt > INTERACTION_TOKEN_LIFETIME_MS) {
            life.expiredTokenRequests.push(operation);
            return 'expired';
        }
        return 'ok';
    }

    /** Cases where the user sees "This interaction failed", and handling that risks it. */
    findings(): InteractionFinding[] {
        const findings: InteractionFinding[] = [];
        for (const life of this.lives.values()) {
            if (life.missedDeadline) {
                findings.push({
                    kind: 'missed-deadline',
                    interaction: life.label,
                    detail: `the first response came after ${INITIAL_RESPONSE_DEADLINE_MS} ms (requests sent first: ${life.preAckRequests.join(', ') || 'none'})`,
                });
            } else if (life.acknowledgedAt === null) {
                findings.push({
                    kind: 'never-acknowledged',
                    interaction: life.label,
                    detail: 'the bot never sent a first response',
                });
            }
            if (life.expiredTokenRequests.length) {
                findings.push({
                    kind: 'expired-token',
                    interaction: life.label,
                    detail: `used the token after 15 minutes: ${life.expiredTokenRequests.join(', ')}`,
                });
            }
            if (life.preAckRequests.length && !life.missedDeadline) {
                findings.push({
                    kind: 'request-before-response',
                    interaction: life.label,
                    detail: life.preAckRequests.join(', '),
                });
            }
        }
        return findings;
    }
}
