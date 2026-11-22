import { checks } from '../../services/social.js';

export function readChecklist(fields) {
  return Object.fromEntries(Object.keys(checks).map(key => [key,fields.get(key)==='on']));
}

export default function PublishChecklist() {
  return <fieldset><legend>Pre-publish checklist</legend>
    {Object.entries(checks).map(([key,label]) => <label key={key} className="block">
      <input name={key} type="checkbox" required /> {label}
    </label>)}
  </fieldset>;
}
