import type { NextApiRequest, NextApiResponse } from 'next';
import handler from '../pages/api/ci/notify';

function request(method: string) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  handler({ method } as NextApiRequest, res as unknown as NextApiResponse);
  return res;
}

test('retired webhook returns 410 without requiring a payload', () => {
  const res = request('POST');
  expect(res.status).toHaveBeenCalledWith(410);
  expect(res.json).toHaveBeenCalledWith({
    error: 'ENDPOINT_RETIRED',
    message: 'The CI notification service has been permanently discontinued. Please remove this webhook from your CI configuration.',
  });
});

test('other methods still return 405', () => {
  expect(request('GET').status).toHaveBeenCalledWith(405);
});
