export const userIdentityColumns = {
  id: true,
  name: true,
  firstName: true,
  lastName: true,
  email: true,
  status: true,
  phone: true,
  image: true,
  gender: true,
  birthDate: true,
  preferredLanguage: true,
  timezone: true,
} as const;

export const userBaseColumns = {
  id: true,
  name: true,
  firstName: true,
  lastName: true,
  status: true,
  image: true,
  gender: true,
} as const;

// Who is on the other side of an assignment: enough to show and contact the
// person, without birth date, phone or account flags (AKK-142, BE-16).
export const userContactColumns = {
  ...userBaseColumns,
  email: true,
} as const;
