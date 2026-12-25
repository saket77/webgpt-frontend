import { Channel } from './bridge/channel.js';
import { ChromeListeners } from './bridge/chromeListeners.js';
import { ClientSession } from './bridge/clientSession.js';
import { TabGroupManager } from './bridge/tabGroupManager.js';
import { TabPicker } from './bridge/tabPicker.js';
import { TabRegistry } from './bridge/tabRegistry.js';
import type { Selection } from './bridge/types.js';
import { validRelay, type Pick } from './protocol.js';
import { diagnostics, type Report, type Reason } from './diagnostics.js';
import type { Owner } from './routes.js';

const pickerUrl = chrome.runtime.getURL('connect.html');

type Pending = Pick & { owner: Owner; report: Report; tabId?: number; suggested?: number; accepting?: boolean };

// The control socket alone can supply a relay URL. A picker page can only act on
// its own request, identified by Chrome's sender tab ID, never a query parameter.
export class Connections {
  private listeners = new ChromeListeners();
  private registry = new TabRegistry(this.listeners);
  private groups = new TabGroupManager(this.registry, this.listeners);
  private picker = new TabPicker(this.registry, this.groups);
  private ready = Promise.all([this.registry.ready, this.groups.ready]);
  private pending = new Map<string, Pending>();
  private active = new Map<string, ClientSession>();
  // One queue across control sockets. Before committing each selection the
  // picker rereads current ownership, including the winner of any prior race.
  private approval = Promise.resolve();

  constructor(private changed: () => void) {
    this.registry.onChange = changed;
    this.listeners.add(chrome.tabs.onRemoved, tabId => this.cancelTab(tabId));
    this.listeners.add(chrome.tabs.onUpdated, (tabId, change) => {
      if (change.url && change.url !== pickerUrl) this.cancelTab(tabId);
    });
  }

  private cancelTab(tabId: number) {
    const request = [...this.pending.values()].find(item => item.tabId === tabId);
    if (request && !request.accepting) this.reject(request.sessionId, 'picker_closed');
  }

  private refresh() {
    this.listeners.setEnabled(!!(this.pending.size || this.active.size));
    this.changed();
  }

  describe(id: string) {
    const client = this.active.get(id);
    return client ? { tabIds: this.registry.tabIdsOf(client), color: this.groups.colorOf(client) } : { tabIds: [] };
  }

  userAction(sessionId: string, event: 'stop' | 'disconnect') {
    const report = this.active.get(sessionId)?.report ?? this.pending.get(sessionId)?.report;
    report?.(event, 'user');
  }

  async request(pick: Pick, owner: Owner) {
    const { sessionId } = pick;
    if (this.pending.has(sessionId) || this.active.has(sessionId)) return;
    const report = diagnostics(sessionId, owner.send, () => this.describe(sessionId).tabIds.length);
    if (!validRelay(pick.relayUrl, owner.origin)) {
      report('connection_error', 'relay_failed');
      owner.send({ type: 'reject', sessionId });
      throw new Error('Invalid WebGPT relay address.');
    }
    const request: Pending = {
      type: 'pick', sessionId, client: pick.client, internal: pick.internal, relayUrl: pick.relayUrl, owner, report,
    };
    this.pending.set(sessionId, request);
    this.refresh();
    try {
      await this.ready;
      const [current] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (owner.source !== 'local') request.suggested = current?.id;
      if (!this.pending.has(sessionId)) return;
      const tab = await chrome.tabs.create({ url: pickerUrl, active: true });
      request.tabId = tab.id!;
      if (this.pending.get(sessionId) !== request) {
        await this.closePicker(request);
        return;
      }
      report('picker_opened');
      await this.registry.reserve(tab.id!);
      await this.groups.ungroup(tab.id!);
    } catch (error) {
      this.reject(sessionId, 'picker_failed');
      throw error;
    }
  }

  async fromPicker(sender: chrome.runtime.MessageSender, type: string, selection?: Selection) {
    const request = [...this.pending.values()].find(item => item.tabId !== undefined && item.tabId === sender.tab?.id);
    if (!request || sender.url !== pickerUrl || request.accepting) throw new Error('This request is no longer available.');
    if (type === 'candidates') {
      const { tabs, groups } = await this.picker.candidates();
      // Keep the private nonce and control connection out of the picker.
      return { client: request.client, route: request.owner.source, suggested: request.suggested, tabs, groups };
    }
    if (type === 'reject') return this.reject(request.sessionId, 'user');
    if (type !== 'approve' || !selection) throw new Error('Choose tabs to share.');
    request.accepting = true;
    try {
      const action = this.approval.then(async () => {
        if (this.pending.get(request.sessionId) !== request) throw new Error('This request expired.');
        await this.connect(request, selection);
      });
      this.approval = action.catch(() => {});
      await action;
    } catch (error) {
      this.reject(request.sessionId, 'picker_failed');
      throw error;
    }
  }

  private async connect(request: Pending, selection: Selection) {
    const { sessionId, client, tabId, report } = request;
    const channel = await Channel.open(request.relayUrl).catch(error => {
      this.reject(sessionId, 'relay_failed');
      throw error;
    });
    if (this.pending.get(sessionId) !== request) {
      channel.close('Cancelled');
      return;
    }
    this.registry.unreserve(tabId!);
    const session = new ClientSession(channel, this.registry, {
      clientName: client, background: false, tabGroup: { title: client },
    });
    this.active.set(sessionId, session);
    session.report = (event, reason) => {
      if (this.active.get(sessionId) === session) report(event, reason);
    };
    session.onClose = () => {
      const relayClosedFirst = this.active.has(sessionId);
      if (relayClosedFirst) session.report?.('disconnect', 'relay_closed');
      this.active.delete(sessionId);
      void this.registry.releaseAll(session);
      void this.groups.orphan(session);
      this.refresh();
      if (relayClosedFirst) request.owner.send({ type: 'disconnect', sessionId });
    };
    this.groups.register(session);
    try {
      const tabs = await this.picker.apply(selection, session, tabId!);
      if (channel.closed) {
        await this.registry.releaseAll(session);
        throw new Error('Client disconnected.');
      }
      this.pending.delete(sessionId);
      session.report?.('picker_approved', 'user');
      if (selection.groupId !== undefined) session.report?.('group_adopted');
      session.didInitialize();
      this.refresh();
      const [first] = tabs;
      if (first) {
        await chrome.tabs.update(first.id!, { active: true }).catch(() => {});
        await chrome.windows.update(first.windowId, { focused: true }).catch(() => {});
      }
      if (!tabs.some(tab => tab.id === tabId)) await this.closePicker(request);
    } catch (error) {
      this.active.delete(sessionId);
      session.close('Could not share these tabs');
      await this.registry.releaseAll(session);
      throw error;
    }
  }

  private async closePicker(request: Pending) {
    if (request.tabId === undefined) return;
    this.registry.unreserve(request.tabId);
    const tab = await chrome.tabs.get(request.tabId).catch(() => undefined);
    if (tab?.url === pickerUrl && (!tab.pendingUrl || tab.pendingUrl === pickerUrl))
      await chrome.tabs.remove(request.tabId).catch(() => {});
  }

  private reject(sessionId: string, reason: Reason) {
    const request = this.pending.get(sessionId);
    if (!request) return;
    request.report(reason === 'user' || reason === 'picker_closed' ? 'picker_rejected' : 'connection_error', reason);
    request.owner.send({ type: 'reject', sessionId });
    this.end(sessionId);
  }

  end(sessionId: string) {
    const request = this.pending.get(sessionId);
    this.pending.delete(sessionId);
    if (request) void this.closePicker(request);
    const session = this.active.get(sessionId);
    this.active.delete(sessionId);
    session?.close('Disconnected');
    this.refresh();
  }

}
