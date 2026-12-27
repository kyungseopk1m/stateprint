import { StateprintError, stateprint } from 'stateprint';

// The editor still has London. A second tab has already saved Paris.
export async function rename(mode, name, guard = true) {
  const before = { name: 'Lee', city: 'Paris' };
  let profile = { ...before };
  let message;
  const readProfile = () => ({ ...profile });
  const saveProfile = () => {
    if (mode === 'full') profile = { name, city: 'London' };
    if (mode === 'patch') profile.name = name;
    message = 'Saved';
  };

  let code = 'PASS';
  let report;
  try {
    report = await stateprint.verify({
      name: 'Rename profile',
      read: readProfile,
      action: saveProfile,
      expect: guard ? { saved: { name }, unchanged: '*' } : { saved: { name } },
    });
  } catch (error) {
    if (!(error instanceof StateprintError)) throw error;
    code = error.code;
    report = error.report;
  }
  return { before, after: readProfile(), message, code, report };
}
