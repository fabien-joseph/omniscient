import { describe, expect, it } from 'vitest';
import { parseClientMessage } from './client-message.js';

describe('parseClientMessage', () => {
  it('accepts valid messages', () => {
    expect(parseClientMessage('{"type":"prompt","text":"hi"}')).toEqual({
      type: 'prompt',
      text: 'hi',
    });
    expect(parseClientMessage('{"type":"cancel"}')).toEqual({ type: 'cancel' });
    expect(parseClientMessage('{"type":"open_conversation","conversationId":"c1"}')).toEqual({
      type: 'open_conversation',
      conversationId: 'c1',
    });
    expect(parseClientMessage('{"type":"close_conversation","conversationId":"c1"}')).toEqual({
      type: 'close_conversation',
      conversationId: 'c1',
    });
    expect(parseClientMessage('{"type":"open_conversation"}')).toBeNull();
    expect(parseClientMessage('{"type":"new_conversation"}')).toEqual({
      type: 'new_conversation',
    });
    expect(
      parseClientMessage('{"type":"permission_response","requestId":"p1","optionId":null}'),
    ).toEqual({ type: 'permission_response', requestId: 'p1', optionId: null });
    expect(parseClientMessage('{"type":"set_setting","settingId":"model","value":"m"}')).toEqual({
      type: 'set_setting',
      settingId: 'model',
      value: 'm',
    });
    expect(parseClientMessage('{"type":"refresh_maps"}')).toEqual({ type: 'refresh_maps' });
    expect(parseClientMessage('{"type":"update_map","project":"orders"}')).toEqual({
      type: 'update_map',
      project: 'orders',
    });
    expect(parseClientMessage('{"type":"update_map"}')).toBeNull();
    expect(parseClientMessage('{"type":"update_map","project":""}')).toBeNull();
  });

  it('accepts images, with or without text', () => {
    const image = { mimeType: 'image/png', data: 'iVBORw0KGgo=' };
    expect(
      parseClientMessage(JSON.stringify({ type: 'prompt', text: '', images: [image] })),
    ).toEqual({ type: 'prompt', text: '', images: [image] });
    expect(
      parseClientMessage(JSON.stringify({ type: 'prompt', text: 'look', images: [image, image] })),
    ).toMatchObject({ images: [image, image] });
  });

  it('rejects bad images', () => {
    const prompt = (images: unknown) => JSON.stringify({ type: 'prompt', text: 'x', images });
    const png = (data: string) => ({ mimeType: 'image/png', data });
    expect(
      parseClientMessage(prompt([{ mimeType: 'image/svg+xml', data: 'PHN2Zz4=' }])),
    ).toBeNull();
    expect(parseClientMessage(prompt([png('not base64!')]))).toBeNull();
    expect(parseClientMessage(prompt([png('data:image/png;base64,AAAA')]))).toBeNull();
    expect(parseClientMessage(prompt(Array.from({ length: 6 }, () => png('AAAA'))))).toBeNull();
    expect(parseClientMessage(prompt([png('A'.repeat(7 * 1024 * 1024))]))).toBeNull();
    expect(parseClientMessage('{"type":"prompt","text":"  ","images":[]}')).toBeNull();
  });

  it('strips unknown fields', () => {
    expect(parseClientMessage('{"type":"cancel","extra":1}')).toEqual({ type: 'cancel' });
  });

  it('rejects invalid JSON, unknown types and wrong shapes', () => {
    expect(parseClientMessage('not json')).toBeNull();
    expect(parseClientMessage('{"type":"shutdown"}')).toBeNull();
    expect(parseClientMessage('{"type":"prompt"}')).toBeNull();
    expect(parseClientMessage('{"type":"prompt","text":""}')).toBeNull();
    expect(parseClientMessage('{"type":"permission_response","requestId":"p1"}')).toBeNull();
    expect(parseClientMessage('[]')).toBeNull();
    expect(parseClientMessage('{"type":"set_setting","settingId":"model"}')).toBeNull();
  });
});
