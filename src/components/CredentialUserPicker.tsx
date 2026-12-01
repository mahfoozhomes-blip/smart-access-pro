import type { CredentialPerson, CredentialPersonAccess } from '../lib/credentials';
import { ROLE_SHORT } from '../lib/permissions';

interface CredentialUserPickerProps {
  people: CredentialPerson[];
  selectedId: string | null;
  method: 'rfid' | 'fingerprint';
  /** Live access state for a person, including their per-method permission. */
  accessFor: (person: CredentialPerson) => CredentialPersonAccess;
  onSelect: (person: CredentialPerson) => void;
  disabled?: boolean;
}

/**
 * Same "Added Users" experience the add-credential dialogs use, so a
 * joystick-enrolled credential can be renamed or combined with an existing
 * person. The live status beside each name makes a revoked account visible
 * before the record is saved.
 */
export function CredentialUserPicker({
  people,
  selectedId,
  method,
  accessFor,
  onSelect,
  disabled,
}: CredentialUserPickerProps) {
  const noun = method === 'rfid' ? 'card' : 'fingerprint';
  return (
    <div className="rounded-xl border border-white/10 bg-navy-50/60 p-3.5">
      <p className="text-[12px] font-semibold text-navy-800">Link to a user from Added Users</p>
      <p className="mt-1 text-[11px] leading-relaxed text-navy-400">
        Rename the {noun} above, or pick a person to combine this {noun} with their account. Their
        name, category and assignment are filled in automatically.
      </p>
      <div className="mt-2 grid max-h-56 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
        {people.map((person) => {
          const access = accessFor(person);
          // Linking a credential is an explicit grant, so only a revoked person
          // is marked as blocking. A switched-off method is informational here:
          // it is derived from the person's other rows and clears as soon as
          // this credential is enabled.
          const blocked = !access.active;
          const selected = selectedId === person.id;
          return (
            <button
              key={person.id}
              type="button"
              disabled={disabled}
              onClick={() => onSelect(person)}
              aria-pressed={selected}
              className={`flex min-w-0 items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition ${
                selected
                  ? 'border-emerald-300/40 bg-emerald-400/10'
                  : 'border-white/10 bg-[#0f1622]/60 enabled:hover:border-emerald-300/30'
              }`}
            >
              <span className="min-w-0">
                <span className="block truncate text-[12px] font-medium text-navy-800">
                  {person.name}
                </span>
                <span className="block truncate text-[10px] text-navy-400">
                  {person.email || ROLE_SHORT[person.role]}
                </span>
                <span
                  className={`block truncate text-[10px] ${
                    blocked ? 'text-coral-300' : 'text-emerald-300'
                  }`}
                >
                  {access.label}
                </span>
              </span>
              <span className="shrink-0 rounded-full border border-white/10 px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-navy-400">
                {ROLE_SHORT[person.role]}
              </span>
            </button>
          );
        })}
        {people.length === 0 && (
          <p className="text-[11.5px] text-navy-400">No users yet. Add one in Users first.</p>
        )}
      </div>
    </div>
  );
}
