import type { RequestLink } from '../../src/board/contract.js';
import { canonicalRequestText } from '../../src/core/request-text.js';
import { requestLinkLabels } from '../../src/names.js';

export const LINKED_ID = 'D-1';
export const REQUEST_LINK: RequestLink = { point: 'merge', item: 'B-1', ref: '42', head: 'a'.repeat(40) };

export const linkedRequest = (id = LINKED_ID, link = REQUEST_LINK) => ({
  id,
  title: 'Private title',
  question: 'Private question',
  options: [{ key: 'approve', text: 'Go' }, { key: 'stop', text: 'Stop' }],
  fields: [
    { label: requestLinkLabels.point, text: link.point },
    { label: requestLinkLabels.item, text: link.item },
    { label: requestLinkLabels.ref, text: link.ref },
    { label: requestLinkLabels.head, text: link.head },
    { label: 'Reason', text: 'Private field' },
  ],
});

/** The row of a close, which holds the link in its own keys. */
export const closedLinkRow = (id = LINKED_ID, link = REQUEST_LINK) => ({
  item: `${id}: Private title`, date: '2030-01-02', decision: 'Go on',
  board_item: link.item, point: link.point, ref: link.ref, head: link.head,
});

/** The row of an answer, which holds the link in the text of the request. */
export const answeredLinkRow = (request = linkedRequest()) => {
  const text = canonicalRequestText(request);
  if (!text.ok) throw new Error(text.error);
  return { item: `${request.id}: ${request.title}`, date: '2030-01-02', decision: 'stop', at: '2030-01-02T03:04:05.678Z', request: text.value };
};
