/** Saved & driven drives endpoints (server/routes/account.ts). */
import { accountRequest } from '../../../api/accountRequest';
import type { MyDrive, MyDrivesResponse, PutMyDriveResponse } from '../../../shared/api';

export const myDrivesApi = {
  list: (token: string) => accountRequest<MyDrivesResponse>('/api/account/drives', { token }),
  /** `base`: updatedAt of the copy this change was made from, null for a new drive (see PutMyDriveResponse). */
  put: (token: string, drive: MyDrive, base: number | null) =>
    accountRequest<PutMyDriveResponse>(`/api/account/drives/${drive.id}`, {
      method: 'PUT',
      token,
      body: JSON.stringify({ drive, base }),
    }),
  /** With `base`, removed only if still that version; otherwise answers with the current copy. Undefined = removed. */
  remove: (token: string, id: string, base?: number) =>
    accountRequest<PutMyDriveResponse | undefined>(`/api/account/drives/${id}${base === undefined ? '' : `?base=${base}`}`, {
      method: 'DELETE',
      token,
    }),
};
