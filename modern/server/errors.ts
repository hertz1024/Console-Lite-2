export class AppError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export const accessRequired = () => new AppError(401, 'ACCESS_REQUIRED', '此设备没有会议访问权限。');
