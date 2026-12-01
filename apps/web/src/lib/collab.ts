import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { useEffect, useState } from "react";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";

/** Must match apps/server/src/lib/ydoc.ts */
export const BLOCKS_FRAGMENT = "blocks";
export const TITLE_TEXT = "title";

export type SyncStatus = "connecting" | "synced" | "saving" | "offline";

export type Collab = {
  doc: Y.Doc;
  provider: HocuspocusProvider;
  local: IndexeddbPersistence;
};

function collabUrl() {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/collab`;
}

/**
 * One WebSocket for every page: opening a page only sends its auth and sync messages over the
 * connection that is already open, instead of setting up a new one each time.
 */
let socket: HocuspocusProviderWebsocket | null = null;
function sharedSocket() {
  socket ??= new HocuspocusProviderWebsocket({ url: collabUrl() });
  return socket;
}

/**
 * The socket authenticates with the session cookie it was opened with, so it must be replaced when
 * the signed-in user changes. Also forgets every cached page.
 */
export function resetCollab() {
  for (const id of [...cache.keys()]) destroyEntry(id);
  socket?.destroy();
  socket = null;
}

type Timer = ReturnType<typeof setTimeout>;
type Entry = { collab: Collab; refs: number; denied: boolean; detach?: Timer; expire?: Timer };

/**
 * Pages opened recently stay in memory (detached from the server) so going back to one shows it
 * at once, and a page hovered in the sidebar starts loading before the click.
 */
const cache = new Map<string, Entry>();
/** How long a page left behind stays connected, so coming straight back needs no new handshake. */
const DETACH_MS = 10_000;
/** How long it then stays in memory. */
const KEEP_MS = 5 * 60_000;
const MAX_IDLE = 20;

function createEntry(pageId: string): Entry {
  const doc = new Y.Doc();
  const local = new IndexeddbPersistence(`calepin:${pageId}`, doc);
  const provider = new HocuspocusProvider({
    websocketProvider: sharedSocket(),
    name: pageId,
    document: doc,
    // Authentication happens with the session cookie; the token only triggers the auth handshake.
    token: "session",
  });
  const entry: Entry = { collab: { doc, provider, local }, refs: 0, denied: false };
  provider.on("authenticationFailed", () => (entry.denied = true));
  return entry;
}

function destroyEntry(pageId: string) {
  const entry = cache.get(pageId);
  if (!entry) return;
  cache.delete(pageId);
  clearTimeout(entry.detach);
  clearTimeout(entry.expire);
  const { provider, local, doc } = entry.collab;
  provider.destroy();
  local.destroy();
  doc.destroy();
}

function acquire(pageId: string): Entry {
  // Refused earlier: ask again with a fresh provider, in case access was granted since.
  if (cache.get(pageId)?.denied && !cache.get(pageId)!.refs) destroyEntry(pageId);
  let entry = cache.get(pageId);
  if (entry)
    cache.delete(pageId); // re-inserted below: the map stays ordered oldest first
  else entry = createEntry(pageId);
  cache.set(pageId, entry);
  entry.refs++;
  clearTimeout(entry.detach);
  clearTimeout(entry.expire);
  entry.detach = entry.expire = undefined;
  const { provider } = entry.collab;
  // Presence was cleared when the page was left: give the editor a state to put the user in again.
  if (provider.awareness && provider.awareness.getLocalState() === null) provider.awareness.setLocalState({});
  provider.attach();
  return entry;
}

function release(pageId: string, entry: Entry) {
  if (cache.get(pageId) !== entry || --entry.refs > 0) return;
  const { provider } = entry.collab;
  // Others stop seeing this user on the page right away.
  provider.awareness?.setLocalState(null);
  // Leaving the document on the server waits a little: closing it and opening it again straight
  // away (going back, or React remounting) could reach the server before its first handshake ends.
  entry.detach = setTimeout(() => {
    entry.detach = undefined;
    provider.flushPendingUpdates();
    provider.detach();
    provider.synced = false; // until it syncs again when the page is next opened
    entry.expire = setTimeout(() => destroyEntry(pageId), KEEP_MS);
  }, DETACH_MS);
  const idle = [...cache].filter(([, e]) => e.refs === 0);
  for (const [id] of idle.slice(0, Math.max(0, idle.length - MAX_IDLE))) destroyEntry(id);
}

/** Starts loading a page (local copy and server sync) that is likely to be opened next. */
export function prefetchCollab(pageId: string) {
  const entry = acquire(pageId);
  setTimeout(() => release(pageId, entry), 15_000);
}

/**
 * One Yjs document per page, synced with the server through Hocuspocus and cached
 * locally in IndexedDB so pages open instantly and keep working offline.
 */
export function useCollab(pageId: string) {
  const [collab, setCollab] = useState<Collab | null>(null);
  const [status, setStatus] = useState<SyncStatus>("connecting");
  const [readOnly, setReadOnly] = useState(false);
  const [denied, setDenied] = useState(false);
  const [localState, setLocalState] = useState<"loading" | "empty" | "content">("loading");

  useEffect(() => {
    const entry = acquire(pageId);
    const { doc, provider, local } = entry.collab;
    let alive = true;

    const hasContent = () => doc.getXmlFragment(BLOCKS_FRAGMENT).length > 0 || doc.getText(TITLE_TEXT).length > 0;
    local.whenSynced.then(() => alive && setLocalState(hasContent() ? "content" : "empty"));

    const update = () => {
      if (provider.configuration.websocketProvider.status !== "connected")
        setStatus(provider.isSynced ? "offline" : navigator.onLine ? "connecting" : "offline");
      else if (!provider.isSynced) setStatus("connecting");
      else setStatus(provider.hasUnsyncedChanges ? "saving" : "synced");
    };
    const onAuthenticated = ({ scope }: { scope: string }) => setReadOnly(scope === "readonly");
    const onDenied = () => setDenied(true);
    provider.on("status", update);
    provider.on("synced", update);
    provider.on("unsyncedChanges", update);
    provider.on("authenticated", onAuthenticated);
    provider.on("authenticationFailed", onDenied);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    // A page that was already open (or prefetched) may be authenticated and synced already.
    if (provider.authorizedScope) setReadOnly(provider.authorizedScope === "readonly");
    if (entry.denied) setDenied(true);
    update();

    setCollab(entry.collab);
    return () => {
      alive = false;
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
      provider.off("status", update);
      provider.off("synced", update);
      provider.off("unsyncedChanges", update);
      provider.off("authenticated", onAuthenticated);
      provider.off("authenticationFailed", onDenied);
      release(pageId, entry);
      setCollab(null);
      setStatus("connecting");
      setReadOnly(false);
      setDenied(false);
      setLocalState("loading");
    };
  }, [pageId]);

  // Show the local copy as soon as it is read, unless it is empty (never opened on this device):
  // then wait for the server, rather than showing a blank page that fills in a moment later.
  const ready = localState === "content" || status !== "connecting";
  return { collab, status, readOnly, denied, ready };
}

export type Presence = { clientId: number; name: string; color: string };

/** Other people currently on the page, from the Yjs awareness channel. */
export function usePresence(provider: HocuspocusProvider | undefined) {
  const [people, setPeople] = useState<Presence[]>([]);
  useEffect(() => {
    const awareness = provider?.awareness;
    if (!awareness) return;
    const update = () => {
      const list: Presence[] = [];
      awareness.getStates().forEach((state, clientId) => {
        if (clientId === awareness.clientID || !state.user) return;
        list.push({ clientId, name: state.user.name, color: state.user.color });
      });
      setPeople(list);
    };
    awareness.on("change", update);
    update();
    return () => awareness.off("change", update);
  }, [provider]);
  return people;
}
