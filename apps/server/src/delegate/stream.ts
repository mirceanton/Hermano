import type { Writable } from "node:stream";
import type { DelegationStreamUpdate, LiveTurn } from "@hermano/shared";
import type { DbClient } from "../db/client.js";
import { getLiveTurn, watchDelegation } from "../run/live.js";
import { getDelegationConversation } from "./conversation.js";

/** How long changes are collected before they are sent. */
const FLUSH_DELAY_MS = 80;
/** How often to look for changes nobody announced, such as another reason to wait for a slot, and to show that the connection is alive. */
const CHECK_INTERVAL_MS = 5_000;
/** How long a stream lasts. The browser then opens another, for which it has to be logged in still. */
const MAX_DURATION_MS = 10 * 60_000;

/** What to send of a turn, given what has been sent of it: only the rest of its texts, if they go on from there. */
function liveUpdate(before: LiveTurn | null, after: LiveTurn | null): DelegationStreamUpdate["live"] {
  if (!after) return null;
  if (!before || !after.reasoning.startsWith(before.reasoning) || !after.text.startsWith(before.text)) return { ...after, append: false };
  return { reasoning: after.reasoning.slice(before.reasoning.length), text: after.text.slice(before.text.length), tools: after.tools, append: true };
}

/** Writes a delegation's conversation, and every change to it, to `out` as server-sent events. Ends it once the delegation has finished. */
export function streamDelegation(db: DbClient, delegationId: number, out: Writable): void {
  let sentConversation = "";
  let storedChanged = true;
  // Undefined at first: the client may still show a turn from an earlier stream, so it is told even if there is none.
  let sentLive: LiveTurn | null | undefined;
  let flushTimer: NodeJS.Timeout | undefined;

  const flush = () => {
    flushTimer = undefined;
    // A slow client gets the latest state once it has caught up.
    if (out.writableEnded || out.writableNeedDrain) return;
    const update: DelegationStreamUpdate = {};
    if (storedChanged) {
      storedChanged = false;
      const conversation = getDelegationConversation(db, delegationId);
      if (!conversation) return void out.end();
      const json = JSON.stringify(conversation);
      if (json !== sentConversation) update.conversation = conversation;
      sentConversation = json;
    }
    const live = getLiveTurn(delegationId);
    if (JSON.stringify(live) !== JSON.stringify(sentLive)) update.live = liveUpdate(sentLive ?? null, live);
    sentLive = live;
    if (Object.keys(update).length > 0) out.write(`data: ${JSON.stringify(update)}\n\n`);
    if (update.conversation?.delegation.state === "finished") out.end();
  };
  const schedule = () => void (flushTimer ??= setTimeout(flush, FLUSH_DELAY_MS));

  const unwatch = watchDelegation(delegationId, (change) => {
    storedChanged ||= change === "stored";
    schedule();
  });
  const check = setInterval(() => {
    if (out.writableEnded) return;
    if (!out.writableNeedDrain) out.write(": still here\n\n");
    storedChanged = true;
    schedule();
  }, CHECK_INTERVAL_MS);
  const expiry = setTimeout(() => out.end(), MAX_DURATION_MS);
  const stop = () => {
    unwatch();
    clearInterval(check);
    clearTimeout(expiry);
    clearTimeout(flushTimer);
  };
  out.on("drain", schedule);
  // Ending comes first: nothing may be written, or read from a database that is being closed, after it.
  out.once("finish", stop);
  out.once("close", stop);

  out.write("retry: 1000\n\n");
  flush();
}
