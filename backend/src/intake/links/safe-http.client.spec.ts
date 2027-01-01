import { describe, expect, it } from 'vitest';
import {
  assertSafeHttpUrl,
  isPrivateIpAddress,
} from './safe-http.client.js';

describe('safe-http client URL 校验', () => {
  it('允许公网 http/https 地址', () => {
    expect(assertSafeHttpUrl('https://www.bilibili.com/video/BV1xx411c7mD').hostname).toBe(
      'www.bilibili.com',
    );
    expect(assertSafeHttpUrl('http://example.com/a').protocol).toBe('http:');
  });

  it('拒绝非 http/https、带凭据与内网地址', () => {
    expect(() => assertSafeHttpUrl('file:///etc/passwd')).toThrow('http/https');
    expect(() => assertSafeHttpUrl('ftp://example.com/a')).toThrow('http/https');
    expect(() => assertSafeHttpUrl('https://user:pass@example.com')).toThrow(
      '用户名或密码',
    );
    expect(() => assertSafeHttpUrl('http://localhost:3000/')).toThrow('内网');
    expect(() => assertSafeHttpUrl('http://127.0.0.1/')).toThrow('内网');
    expect(() => assertSafeHttpUrl('http://10.0.0.8/')).toThrow('内网');
    expect(() => assertSafeHttpUrl('http://192.168.1.1/')).toThrow('内网');
    expect(() => assertSafeHttpUrl('http://169.254.169.254/latest/meta-data')).toThrow(
      '内网',
    );
    expect(() => assertSafeHttpUrl('http://[::1]/')).toThrow('内网');
    expect(() => assertSafeHttpUrl('http://service.local/')).toThrow('内网');
    expect(() => assertSafeHttpUrl('not a url')).toThrow('格式不正确');
  });

  it('判断私有 IP 段', () => {
    expect(isPrivateIpAddress('172.16.0.1')).toBe(true);
    expect(isPrivateIpAddress('172.31.255.255')).toBe(true);
    expect(isPrivateIpAddress('172.32.0.1')).toBe(false);
    expect(isPrivateIpAddress('fd00::1')).toBe(true);
    expect(isPrivateIpAddress('fe80::1')).toBe(true);
    expect(isPrivateIpAddress('2408:8207::1')).toBe(false);
  });
});
