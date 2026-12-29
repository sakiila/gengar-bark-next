import type { NextApiRequest, NextApiResponse } from 'next';

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({
      response_type: 'ephemeral',
      text: 'This endpoint only accepts POST requests',
    });
  }

  console.info('ci_notify_post', { retired: true });
  return res.status(410).json({
    error: 'ENDPOINT_RETIRED',
    message: 'The CI notification service has been permanently discontinued. Please remove this webhook from your CI configuration.',
  });
}
