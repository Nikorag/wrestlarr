export class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string, public detail?: unknown) { super(message); }
}
export const notFound = (what: string) => new HttpError(404, `${what} not found`, 'not_found');
export const badRequest = (msg: string, detail?: unknown) => new HttpError(400, msg, 'bad_request', detail);
export const conflict = (msg: string, detail?: unknown) => new HttpError(409, msg, 'conflict', detail);
