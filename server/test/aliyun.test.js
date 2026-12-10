import test from 'node:test';
import assert from 'node:assert/strict';
import { buildListInstancesRequest, buildCreateCampaignParams } from '../src/providers/aliyun.js';

test('阿里云测试连接只列实例，创建任务字段与文档一致', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  const first = buildListInstancesRequest({ accessKeyId: 'id', accessKeySecret: 'secret', regionId: 'cn-shanghai' }, now, 'nonce-1');
  const second = buildListInstancesRequest({ accessKeyId: 'id', accessKeySecret: 'secret', regionId: 'cn-shanghai' }, now, 'nonce-1');
  assert.equal(first.url, 'https://outboundbot.cn-shanghai.aliyuncs.com/');
  assert.equal(first.body, second.body);
  assert.match(first.body, /Action=ListInstances/);
  assert.match(first.body, /Version=2025-11-11/);
  assert.equal(first.body.includes('PhoneNumber'), false);
  assert.equal(first.body.includes('CreateCampaign'), false);
  const params = buildCreateCampaignParams({ instanceId: 'ins', name: '任务', scriptId: 'script-1', callerId: '01012345678', startTime: 10, endTime: 20, phone: '13800138000', referenceId: 'lead-1' });
  assert.equal(params.InstanceId, 'ins');
  assert.equal(params.ScriptId, 'script-1');
  assert.equal(params.MaxAttemptCount, '1');
  assert.equal(params.HolidayRestricted, 'true');
  assert.equal(params['Cases.1.PhoneNumber'], '13800138000');
  assert.match(params.CallableTime, /09:00:00/);
});
