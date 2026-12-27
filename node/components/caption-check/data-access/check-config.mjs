import { getAppConfigDb } from '../../../database.mjs';

/**
 * Whether new captions are checked: the `captionCheck` document in
 * app_config.settings, which the frontend's settings page writes. Off until an
 * admin turns it on, since each check costs some minutes of transcribing on a
 * server without a GPU.
 *
 * @returns {Promise<{ enabled: boolean }>}
 */
export async function getCaptionCheckConfig() {
  const db = await getAppConfigDb();
  const doc = await db.collection('settings').findOne({ name: 'captionCheck' });
  return { enabled: doc?.value?.enabled === true };
}
