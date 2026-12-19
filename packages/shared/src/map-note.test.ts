import { describe, expect, it } from 'vitest';
import { withMapNote, withoutMapNote } from './map-note.js';

describe('map-note', () => {
  it('appends the note block after the user text', () => {
    expect(withMapNote('Check orders', 'orders: current')).toBe(
      'Check orders\n\n<omniscient_map_check>\norders: current\n</omniscient_map_check>',
    );
  });

  it('removes a trailing note block including trailing whitespace', () => {
    const noted = withMapNote('Check orders', 'line 1\nline 2');
    expect(withoutMapNote(noted)).toBe('Check orders');
    expect(withoutMapNote(`${noted}  \n\t\n`)).toBe('Check orders');
  });

  it('keeps text unchanged when there is no trailing note block', () => {
    const plain = 'Check orders';
    expect(withoutMapNote(plain)).toBe(plain);

    const middle = `${withMapNote('Check orders', 'note')}\n\nMore text after`;
    expect(withoutMapNote(middle)).toBe(middle);

    const unclosed = 'Check orders\n\n<omniscient_map_check>\nmissing close';
    expect(withoutMapNote(unclosed)).toBe(unclosed);

    const noBlankLine = 'Check orders\n<omniscient_map_check>\nnote\n</omniscient_map_check>';
    expect(withoutMapNote(noBlankLine)).toBe(noBlankLine);
  });
});
