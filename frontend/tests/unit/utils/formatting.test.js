import { formatRoleName } from '@/utils/formatting';

describe('formatRoleName', () => {
  it('formats "admin" as "Admin"', () => {
    expect(formatRoleName('admin')).toBe('Admin');
  });

  it('formats "subject_manager" as "Subject Manager"', () => {
    expect(formatRoleName('subject_manager')).toBe('Subject Manager');
  });

  it('formats "user" as "User"', () => {
    expect(formatRoleName('user')).toBe('User');
  });

  it('returns empty string for undefined', () => {
    expect(formatRoleName(undefined)).toBe('');
  });

  it('returns empty string for null', () => {
    expect(formatRoleName(null)).toBe('');
  });

  it('returns empty string for empty string', () => {
    expect(formatRoleName('')).toBe('');
  });
});
