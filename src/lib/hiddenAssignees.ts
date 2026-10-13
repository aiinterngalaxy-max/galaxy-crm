/** Team members who are never offered in an "Assign To" / "Performed by" picker (lower-case names). */
export const HIDDEN_ASSIGNEE_NAMES = [
  'aryan mehta', 'galaxy ai intern', 'jack', 'varsha galaxyquote', 'galaxyhome automation', 'galaxy homeautomation',
  'maadhav agarwal', 'purva raut', 'funk patel',
]

export const isHiddenAssignee = (name?: string): boolean => HIDDEN_ASSIGNEE_NAMES.includes((name || '').trim().toLowerCase())
