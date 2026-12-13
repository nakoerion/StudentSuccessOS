/** System roles (role.tenant_id IS NULL). Keys are stable; names are English defaults. */
export const SYSTEM_ROLES = [
  { key: "student", name: "Student" },
  { key: "parent", name: "Parent" },
  { key: "teacher", name: "Teacher" },
  { key: "advisor", name: "Advisor" },
  { key: "trainer", name: "Trainer" },
  { key: "admin", name: "Admin" },
] as const;

export type SystemRoleKey = (typeof SYSTEM_ROLES)[number]["key"];

/** Baseline permissions. The full RBAC service layer comes in a later slice. */
export const PERMISSIONS = [
  { key: "tenant.manage", description: "Manage school settings, units and roles" },
  { key: "roster.read", description: "View students, guardians, staff and classes" },
  { key: "roster.write", description: "Create and edit roster records" },
  { key: "roster.import", description: "Run CSV / OneRoster imports" },
  { key: "invitation.manage", description: "Create and revoke invitations" },
  { key: "guardianship.read_own", description: "View own linked students" },
  { key: "consent.manage_own", description: "Give or revoke consent for self or own children" },
  { key: "consent.subject", description: "Is asked for consent at first sign-in (or routed to a guardian below the pack's consent age)" },
  { key: "audit.read", description: "Read the audit log" },
  { key: "tutor.use", description: "Use the AI tutor for own learning" },
  { key: "mastery.read", description: "View concept mastery across students (advisor heatmap)" },
  { key: "ai_usage.read", description: "View the school's AI spend against its budget and evaluation results" },
  { key: "assignment.manage", description: "Set assignments for the classes one teaches (every class with tenant.manage)" },
  { key: "assignment.read_own", description: "See the assignments set for one's own classes" },
] as const;

export const ROLE_PERMISSIONS: Record<SystemRoleKey, readonly (typeof PERMISSIONS)[number]["key"][]> = {
  admin: ["tenant.manage", "roster.read", "roster.write", "roster.import", "invitation.manage", "audit.read", "mastery.read", "ai_usage.read", "assignment.manage"],
  advisor: ["roster.read", "mastery.read"],
  teacher: ["roster.read", "assignment.manage"],
  trainer: ["roster.read"],
  parent: ["guardianship.read_own", "consent.manage_own"],
  student: ["consent.manage_own", "consent.subject", "tutor.use", "assignment.read_own"],
};
