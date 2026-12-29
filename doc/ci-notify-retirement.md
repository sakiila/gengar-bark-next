# POST /api/ci/notify 已下线

CI 维护者请删除对应的 webhook 并停止重试。POST 返回 HTTP 410 Gone 和 ENDPOINT_RETIRED，其他方法仍返回 405。

处理器仅记录 ci_notify_post 和停用状态，不读取业务字段、不写构建记录、不发送 Slack 通知。历史数据和其他路由保持不变。
