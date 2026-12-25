import type { Candidates, Selection } from './bridge/types.js';
import { SLOT, WS_ORIGIN } from './slot.js';

const form = document.querySelector('form')!;
const share = document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const cancel = document.querySelector<HTMLButtonElement>('#cancel')!;
const tabs = document.querySelector('#tabs')!;
const groups = document.querySelector<HTMLElement>('#groups')!;
const alert = document.querySelector('#error')!;

async function call(type: string, selection?: Selection) {
  const response = await chrome.runtime.sendMessage({ type, selection });
  if (response.error) throw new Error(response.error);
  return response.value;
}

function option(parent: Element, name: string, id: number, title: string, subtitle: string, checked = false) {
  const label = document.createElement('label');
  const input = document.createElement('input');
  input.type = name === 'tab' ? 'checkbox' : 'radio';
  input.name = name;
  input.checked = checked;
  input.value = String(id);
  const text = document.createElement('span');
  text.textContent = title;
  const description = document.createElement('small');
  description.textContent = subtitle;
  text.append(description);
  label.append(input, text);
  parent.append(label);
}

function failed(reason: Error) {
  alert.textContent = reason.message;
  share.disabled = true;
}

async function load() {
  const data: Candidates & { client: string; suggested?: number; route: string } = await call('candidates');
  if (data.route === 'local') {
    document.querySelector('header')!.append(' LOCAL');
    document.querySelector('h1')!.textContent = 'Share tabs with a local client';
    document.querySelector('#notice')!.textContent =
      'Only approve a request you started. The client supplies its name and may send page data to its AI provider.';
  } else if (SLOT === 'hosted') {
    document.querySelector('header')!.append(' HOSTED');
    document.querySelector('h1')!.textContent = 'Share tabs with ' + new URL(WS_ORIGIN).host;
    document.querySelector('#notice')!.textContent = 'The hosted service receives data from the tabs you share.';
  }
  document.querySelector('#client')!.textContent = data.client;
  for (const tab of data.tabs)
    option(tabs, 'tab', tab.id!, tab.title || 'Untitled', tab.url && tab.url !== 'about:blank' ? new URL(tab.url).origin : 'Blank page', tab.id === data.suggested);
  if (!data.tabs.length) tabs.append('No available tabs');
  for (const group of data.groups)
    option(groups, 'group', group.id, group.title || 'Untitled group', group.tabs.map(tab => tab.title).join(' · '));
  groups.hidden = !data.groups.length;
  share.disabled = !form.querySelector('input:checked');
}

form.addEventListener('change', event => {
  const selected = event.target as HTMLInputElement;
  for (const input of form.querySelectorAll<HTMLInputElement>('input:checked'))
    if (input.name !== selected.name) input.checked = false;
  share.disabled = !form.querySelector('input:checked');
});
form.addEventListener('submit', event => {
  event.preventDefault();
  if (share.disabled) return;
  const data = new FormData(form);
  const group = data.get('group');
  const selection = group ? (group === 'blank' ? {} : { groupId: Number(group) }) : { tabIds: data.getAll('tab').map(Number) };
  share.disabled = true;
  cancel.disabled = true;
  void call('approve', selection).catch(failed);
});
cancel.addEventListener('click', () => void call('reject').catch(failed));
void load().catch(failed);
