import { normalizeBdPhone } from './phone';

describe('normalizeBdPhone', () => {
  it.each([
    ['01712345678', '+8801712345678'],
    ['+8801712345678', '+8801712345678'],
    ['8801912-345678', '+8801912345678'],
    ['017 1234 5678', '+8801712345678'],
  ])('accepts %s', (input, out) => expect(normalizeBdPhone(input)).toBe(out));

  it.each(['0171234567', '01212345678', '+441234567890', 'abc'])('rejects %s', (input) => {
    expect(normalizeBdPhone(input)).toBeNull();
  });
});
