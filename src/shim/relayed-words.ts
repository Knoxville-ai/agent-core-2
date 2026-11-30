/**
 * Words the platform relays for someone it can't vouch for, as message rows:
 * sender_kind `system` and no sender.
 *
 * The call mirror files what a phone caller said this way when they didn't
 * confirm who they are with their PIN, and the summary of such a call
 * (../voice/call-mirror.ts): caller ID alone made them look like a member. The
 * history builder presents these rows to the model as untrusted platform data,
 * never as its user's own words (routes-messages.ts historyToOpenaiMessages).
 * The console keeps showing them in their place in the transcript: it goes by
 * the row's role.
 *
 * A task's instructions are stored as a `system` sender too, but they name the
 * agent that sent them, so they are not this. Neither is a stored `system`-role
 * row (a platform wake-up), which is presented as platform data by its role.
 */

/** The sender fields of a relayed row (spread into an insert). */
export const RELAYED_FOR_UNKNOWN = { senderKind: "system", senderId: null } as const;

/** Is this stored row words the platform relayed for someone it can't vouch for? */
export function isRelayedForUnknown(row: {
  role: string;
  sender_kind: string | null;
  sender_id: string | null;
}): boolean {
  return (row.role === "user" || row.role === "assistant") && row.sender_kind === "system" && !row.sender_id;
}
