// Static, fictional demo data for `npm run seed:demo` (AKK-457).
//
// Every person here is invented: first/last names are common combinations,
// not real people, and every address uses DEMO_EMAIL_DOMAIN, which is the
// marker that `seed:demo:remove` keys on. Universities and cities are real
// public institutions so the demo looks like a German study-abroad agency.

import type { EducationLevel, UserGender } from "../../src/db/index.js";

// All demo users live under this domain. It is the ONLY marker the remove
// script trusts; never reuse it for real accounts.
export const DEMO_EMAIL_DOMAIN = "demo.akkusstudio.com";

export interface DemoConsultant {
  key: string;
  firstName: string;
  lastName: string;
  gender: UserGender;
  phone: string;
  bio: string;
  yearsOfExperience: number;
  specializations: string[];
  languagesSpoken: string[];
  education: string;
  maxActiveStudents: number;
  // Months before "now" the consultant joined the firm.
  joinedMonthsAgo: number;
}

export const CONSULTANTS: DemoConsultant[] = [
  {
    key: "lena.hartmann",
    firstName: "Lena",
    lastName: "Hartmann",
    gender: "female",
    phone: "+49 30 5550 1101",
    bio: "Senior consultant for Master's programmes in engineering and computer science. Former admissions officer at a German technical university.",
    yearsOfExperience: 9,
    specializations: ["Master's admissions", "Engineering", "uni-assist"],
    languagesSpoken: ["German", "English", "Turkish"],
    education: "M.A. Higher Education Management, Universität Kassel",
    maxActiveStudents: 10,
    joinedMonthsAgo: 11,
  },
  {
    key: "jonas.becker",
    firstName: "Jonas",
    lastName: "Becker",
    gender: "male",
    phone: "+49 30 5550 1102",
    bio: "Handles Bachelor's applications and Studienkolleg placements, including the Feststellungsprüfung preparation path.",
    yearsOfExperience: 6,
    specializations: ["Bachelor's admissions", "Studienkolleg", "APS"],
    languagesSpoken: ["German", "English"],
    education: "B.A. International Business, HTW Berlin",
    maxActiveStudents: 10,
    joinedMonthsAgo: 10,
  },
  {
    key: "selin.aydin",
    firstName: "Selin",
    lastName: "Aydın",
    gender: "female",
    phone: "+49 30 5550 1103",
    bio: "Visa and relocation specialist: blocked account, health insurance, residence permit and the first weeks in Germany.",
    yearsOfExperience: 7,
    specializations: ["Student visa", "Blocked account", "Relocation"],
    languagesSpoken: ["German", "English", "Turkish", "Arabic"],
    education: "LL.M. Migration Law, Universität Konstanz",
    maxActiveStudents: 10,
    joinedMonthsAgo: 9,
  },
  {
    key: "marco.weber",
    firstName: "Marco",
    lastName: "Weber",
    gender: "male",
    phone: "+49 30 5550 1104",
    bio: "Vocational training (Ausbildung) and dual-study consultant; works with employers in nursing, IT and hospitality.",
    yearsOfExperience: 5,
    specializations: [
      "Ausbildung",
      "Dual study",
      "Recognition of qualifications",
    ],
    languagesSpoken: ["German", "English", "Spanish"],
    education: "M.Sc. Vocational Education, TU Dresden",
    maxActiveStudents: 10,
    joinedMonthsAgo: 7,
  },
  {
    key: "amira.haddad",
    firstName: "Amira",
    lastName: "Haddad",
    gender: "female",
    phone: "+49 30 5550 1105",
    bio: "Language programme coordinator; runs the German courses from A1 to TestDaF and coaches students for interviews.",
    yearsOfExperience: 4,
    specializations: ["German courses", "TestDaF", "Interview coaching"],
    languagesSpoken: ["German", "English", "Arabic", "French"],
    education: "M.A. German as a Foreign Language, Universität Leipzig",
    maxActiveStudents: 10,
    joinedMonthsAgo: 6,
  },
];

// The stage a student is in. Drives which applications, appointments,
// payments and visa flags the seed gives them.
export type DemoStage =
  | "lead" // just signed up, first consultation done
  | "preparing" // documents and language course in progress
  | "applied" // applications sent, waiting for answers
  | "admitted" // at least one admission
  | "visa" // admission + visa process running
  | "enrolled"; // arrived and enrolled

export interface DemoStudent {
  key: string;
  firstName: string;
  lastName: string;
  gender: UserGender;
  nationality: string;
  countryOfResidence: string;
  cityOfResidence: string;
  birthYear: number;
  consultant: DemoConsultant["key"];
  stage: DemoStage;
  lastGraduated: EducationLevel;
  target: EducationLevel;
  field: string;
  school: string;
  graduationYear: number;
  gpa: number;
  germanLevel: "A1" | "A2" | "B1" | "B2" | "C1";
  englishLevel: "B1" | "B2" | "C1" | "C2";
  nativeLanguage: string;
  // Months before "now" the student registered.
  joinedMonthsAgo: number;
}

// 30 students, 6 per consultant, spread across every stage.
// prettier-ignore
export const STUDENTS: DemoStudent[] = [
  // --- Lena Hartmann: Master's, engineering / CS
  { key: "emre.yildiz", firstName: "Emre", lastName: "Yıldız", gender: "male", nationality: "Turkish", countryOfResidence: "Turkey", cityOfResidence: "Ankara", birthYear: 1999, consultant: "lena.hartmann", stage: "enrolled", lastGraduated: "bachelor", target: "master", field: "Computer Engineering", school: "Middle East Technical University", graduationYear: 2023, gpa: 3.41, germanLevel: "B1", englishLevel: "C1", nativeLanguage: "Turkish", joinedMonthsAgo: 10 },
  { key: "priya.raman", firstName: "Priya", lastName: "Raman", gender: "female", nationality: "Indian", countryOfResidence: "India", cityOfResidence: "Chennai", birthYear: 2000, consultant: "lena.hartmann", stage: "visa", lastGraduated: "bachelor", target: "master", field: "Electrical Engineering", school: "Anna University", graduationYear: 2024, gpa: 3.62, germanLevel: "A2", englishLevel: "C1", nativeLanguage: "Tamil", joinedMonthsAgo: 8 },
  { key: "omar.benali", firstName: "Omar", lastName: "Benali", gender: "male", nationality: "Moroccan", countryOfResidence: "Morocco", cityOfResidence: "Rabat", birthYear: 1998, consultant: "lena.hartmann", stage: "admitted", lastGraduated: "bachelor", target: "master", field: "Mechanical Engineering", school: "Mohammadia School of Engineers", graduationYear: 2022, gpa: 3.18, germanLevel: "B2", englishLevel: "B2", nativeLanguage: "Arabic", joinedMonthsAgo: 7 },
  { key: "thu.nguyen", firstName: "Thu", lastName: "Nguyen", gender: "female", nationality: "Vietnamese", countryOfResidence: "Vietnam", cityOfResidence: "Hanoi", birthYear: 2001, consultant: "lena.hartmann", stage: "applied", lastGraduated: "bachelor", target: "master", field: "Data Science", school: "Hanoi University of Science and Technology", graduationYear: 2024, gpa: 3.55, germanLevel: "A2", englishLevel: "C1", nativeLanguage: "Vietnamese", joinedMonthsAgo: 5 },
  { key: "arash.karimi", firstName: "Arash", lastName: "Karimi", gender: "male", nationality: "Iranian", countryOfResidence: "Iran", cityOfResidence: "Isfahan", birthYear: 1997, consultant: "lena.hartmann", stage: "preparing", lastGraduated: "master", target: "doctorate", field: "Materials Science", school: "Isfahan University of Technology", graduationYear: 2023, gpa: 3.74, germanLevel: "A1", englishLevel: "C1", nativeLanguage: "Persian (Farsi)", joinedMonthsAgo: 3 },
  { key: "defne.korkmaz", firstName: "Defne", lastName: "Korkmaz", gender: "female", nationality: "Turkish", countryOfResidence: "Turkey", cityOfResidence: "İzmir", birthYear: 2002, consultant: "lena.hartmann", stage: "lead", lastGraduated: "bachelor", target: "master", field: "Industrial Engineering", school: "Dokuz Eylül University", graduationYear: 2025, gpa: 3.08, germanLevel: "A1", englishLevel: "B2", nativeLanguage: "Turkish", joinedMonthsAgo: 1 },

  // --- Jonas Becker: Bachelor's / Studienkolleg
  { key: "yusuf.demir", firstName: "Yusuf", lastName: "Demir", gender: "male", nationality: "Turkish", countryOfResidence: "Turkey", cityOfResidence: "Istanbul", birthYear: 2006, consultant: "jonas.becker", stage: "enrolled", lastGraduated: "high_school", target: "bachelor", field: "Natural Sciences track", school: "Kadıköy Anatolian High School", graduationYear: 2024, gpa: 3.70, germanLevel: "C1", englishLevel: "B2", nativeLanguage: "Turkish", joinedMonthsAgo: 11 },
  { key: "fatima.malik", firstName: "Fatima", lastName: "Malik", gender: "female", nationality: "Pakistani", countryOfResidence: "Pakistan", cityOfResidence: "Lahore", birthYear: 2006, consultant: "jonas.becker", stage: "visa", lastGraduated: "high_school", target: "bachelor", field: "Pre-Engineering", school: "Lahore Grammar School", graduationYear: 2025, gpa: 3.52, germanLevel: "B1", englishLevel: "C1", nativeLanguage: "Urdu", joinedMonthsAgo: 6 },
  { key: "chidi.okafor", firstName: "Chidi", lastName: "Okafor", gender: "male", nationality: "Nigerian", countryOfResidence: "Nigeria", cityOfResidence: "Lagos", birthYear: 2005, consultant: "jonas.becker", stage: "applied", lastGraduated: "high_school", target: "bachelor", field: "Science", school: "King's College Lagos", graduationYear: 2024, gpa: 3.33, germanLevel: "B1", englishLevel: "C2", nativeLanguage: "English", joinedMonthsAgo: 5 },
  { key: "laila.hamidi", firstName: "Laila", lastName: "Hamidi", gender: "female", nationality: "Afghan", countryOfResidence: "Turkey", cityOfResidence: "Bursa", birthYear: 2006, consultant: "jonas.becker", stage: "preparing", lastGraduated: "high_school", target: "bachelor", field: "Social Sciences", school: "Bursa Science High School", graduationYear: 2025, gpa: 3.81, germanLevel: "A2", englishLevel: "B2", nativeLanguage: "Persian (Farsi)", joinedMonthsAgo: 4 },
  { key: "mateo.rojas", firstName: "Mateo", lastName: "Rojas", gender: "male", nationality: "Colombian", countryOfResidence: "Colombia", cityOfResidence: "Medellín", birthYear: 2005, consultant: "jonas.becker", stage: "admitted", lastGraduated: "high_school", target: "bachelor", field: "Academic track", school: "Colegio San Ignacio", graduationYear: 2024, gpa: 3.45, germanLevel: "B2", englishLevel: "B2", nativeLanguage: "Spanish", joinedMonthsAgo: 7 },
  { key: "aylin.sahin", firstName: "Aylin", lastName: "Şahin", gender: "female", nationality: "Turkish", countryOfResidence: "Turkey", cityOfResidence: "Antalya", birthYear: 2007, consultant: "jonas.becker", stage: "lead", lastGraduated: "secondary", target: "bachelor", field: "High school (final year)", school: "Antalya Anatolian High School", graduationYear: 2026, gpa: 3.60, germanLevel: "A1", englishLevel: "B1", nativeLanguage: "Turkish", joinedMonthsAgo: 0 },

  // --- Selin Aydın: visa / relocation heavy
  { key: "ahmed.mansour", firstName: "Ahmed", lastName: "Mansour", gender: "male", nationality: "Egyptian", countryOfResidence: "Egypt", cityOfResidence: "Cairo", birthYear: 1999, consultant: "selin.aydin", stage: "visa", lastGraduated: "bachelor", target: "master", field: "Architecture", school: "Cairo University", graduationYear: 2022, gpa: 3.27, germanLevel: "B1", englishLevel: "C1", nativeLanguage: "Arabic", joinedMonthsAgo: 8 },
  { key: "sara.ahmadi", firstName: "Sara", lastName: "Ahmadi", gender: "female", nationality: "Iranian", countryOfResidence: "Iran", cityOfResidence: "Tehran", birthYear: 1998, consultant: "selin.aydin", stage: "enrolled", lastGraduated: "bachelor", target: "master", field: "Biotechnology", school: "University of Tehran", graduationYear: 2021, gpa: 3.66, germanLevel: "B2", englishLevel: "C1", nativeLanguage: "Persian (Farsi)", joinedMonthsAgo: 10 },
  { key: "kerem.aksoy", firstName: "Kerem", lastName: "Aksoy", gender: "male", nationality: "Turkish", countryOfResidence: "Turkey", cityOfResidence: "Eskişehir", birthYear: 2000, consultant: "selin.aydin", stage: "admitted", lastGraduated: "bachelor", target: "master", field: "Economics", school: "Anadolu University", graduationYear: 2023, gpa: 3.12, germanLevel: "B1", englishLevel: "B2", nativeLanguage: "Turkish", joinedMonthsAgo: 6 },
  { key: "dewi.santoso", firstName: "Dewi", lastName: "Santoso", gender: "female", nationality: "Indonesian", countryOfResidence: "Indonesia", cityOfResidence: "Bandung", birthYear: 2001, consultant: "selin.aydin", stage: "applied", lastGraduated: "bachelor", target: "master", field: "Environmental Engineering", school: "Bandung Institute of Technology", graduationYear: 2024, gpa: 3.58, germanLevel: "A2", englishLevel: "C1", nativeLanguage: "Indonesian", joinedMonthsAgo: 4 },
  { key: "youssef.alami", firstName: "Youssef", lastName: "Alami", gender: "male", nationality: "Moroccan", countryOfResidence: "Morocco", cityOfResidence: "Casablanca", birthYear: 2002, consultant: "selin.aydin", stage: "preparing", lastGraduated: "bachelor", target: "master", field: "Business Informatics", school: "Hassan II University", graduationYear: 2025, gpa: 3.04, germanLevel: "A2", englishLevel: "B2", nativeLanguage: "Arabic", joinedMonthsAgo: 2 },
  { key: "elif.ozturk", firstName: "Elif", lastName: "Öztürk", gender: "female", nationality: "Turkish", countryOfResidence: "Turkey", cityOfResidence: "Konya", birthYear: 2001, consultant: "selin.aydin", stage: "lead", lastGraduated: "bachelor", target: "master", field: "Psychology", school: "Selçuk University", graduationYear: 2024, gpa: 3.29, germanLevel: "A1", englishLevel: "B2", nativeLanguage: "Turkish", joinedMonthsAgo: 1 },

  // --- Marco Weber: Ausbildung / dual study
  { key: "juan.herrera", firstName: "Juan", lastName: "Herrera", gender: "male", nationality: "Mexican", countryOfResidence: "Mexico", cityOfResidence: "Guadalajara", birthYear: 2001, consultant: "marco.weber", stage: "enrolled", lastGraduated: "high_school", target: "apprentice", field: "IT specialist (Fachinformatiker)", school: "Preparatoria Jalisco", graduationYear: 2019, gpa: 3.10, germanLevel: "B2", englishLevel: "B2", nativeLanguage: "Spanish", joinedMonthsAgo: 9 },
  { key: "grace.mensah", firstName: "Grace", lastName: "Mensah", gender: "female", nationality: "Ghanaian", countryOfResidence: "Ghana", cityOfResidence: "Accra", birthYear: 1999, consultant: "marco.weber", stage: "visa", lastGraduated: "associate", target: "apprentice", field: "Nursing (Pflegefachfrau)", school: "Accra Nursing Training College", graduationYear: 2021, gpa: 3.40, germanLevel: "B1", englishLevel: "C1", nativeLanguage: "English", joinedMonthsAgo: 7 },
  { key: "burak.celik", firstName: "Burak", lastName: "Çelik", gender: "male", nationality: "Turkish", countryOfResidence: "Turkey", cityOfResidence: "Gaziantep", birthYear: 2003, consultant: "marco.weber", stage: "admitted", lastGraduated: "high_school", target: "apprentice", field: "Mechatronics technician", school: "Gaziantep Vocational High School", graduationYear: 2021, gpa: 2.95, germanLevel: "B1", englishLevel: "B1", nativeLanguage: "Turkish", joinedMonthsAgo: 5 },
  { key: "rina.sato", firstName: "Rina", lastName: "Sato", gender: "female", nationality: "Japanese", countryOfResidence: "Japan", cityOfResidence: "Osaka", birthYear: 2002, consultant: "marco.weber", stage: "applied", lastGraduated: "high_school", target: "apprentice", field: "Hotel management (Hotelfachfrau)", school: "Osaka Prefectural High School", graduationYear: 2020, gpa: 3.35, germanLevel: "B1", englishLevel: "B2", nativeLanguage: "Japanese", joinedMonthsAgo: 4 },
  { key: "samuel.tesfaye", firstName: "Samuel", lastName: "Tesfaye", gender: "male", nationality: "Ethiopian", countryOfResidence: "Ethiopia", cityOfResidence: "Addis Ababa", birthYear: 2000, consultant: "marco.weber", stage: "preparing", lastGraduated: "associate", target: "apprentice", field: "Electrician", school: "Tegbare-id Polytechnic College", graduationYear: 2022, gpa: 3.02, germanLevel: "A2", englishLevel: "B2", nativeLanguage: "Amharic", joinedMonthsAgo: 3 },
  { key: "ana.silva", firstName: "Ana", lastName: "Silva", gender: "female", nationality: "Brazilian", countryOfResidence: "Brazil", cityOfResidence: "Curitiba", birthYear: 2003, consultant: "marco.weber", stage: "lead", lastGraduated: "high_school", target: "apprentice", field: "Dental assistant", school: "Colégio Estadual do Paraná", graduationYear: 2021, gpa: 3.20, germanLevel: "A1", englishLevel: "B1", nativeLanguage: "Portuguese", joinedMonthsAgo: 0 },

  // --- Amira Haddad: language-first students
  { key: "karim.nasser", firstName: "Karim", lastName: "Nasser", gender: "male", nationality: "Lebanese", countryOfResidence: "Lebanon", cityOfResidence: "Beirut", birthYear: 2000, consultant: "amira.haddad", stage: "admitted", lastGraduated: "bachelor", target: "master", field: "International Relations", school: "Lebanese University", graduationYear: 2023, gpa: 3.36, germanLevel: "C1", englishLevel: "C1", nativeLanguage: "Arabic", joinedMonthsAgo: 6 },
  { key: "mina.park", firstName: "Mina", lastName: "Park", gender: "female", nationality: "South Korean", countryOfResidence: "South Korea", cityOfResidence: "Busan", birthYear: 2001, consultant: "amira.haddad", stage: "applied", lastGraduated: "bachelor", target: "master", field: "Music Education", school: "Pusan National University", graduationYear: 2024, gpa: 3.77, germanLevel: "B2", englishLevel: "B2", nativeLanguage: "Korean", joinedMonthsAgo: 5 },
  { key: "zeynep.arslan", firstName: "Zeynep", lastName: "Arslan", gender: "female", nationality: "Turkish", countryOfResidence: "Turkey", cityOfResidence: "Trabzon", birthYear: 2002, consultant: "amira.haddad", stage: "preparing", lastGraduated: "bachelor", target: "master", field: "German Language and Literature", school: "Karadeniz Technical University", graduationYear: 2025, gpa: 3.49, germanLevel: "B2", englishLevel: "B2", nativeLanguage: "Turkish", joinedMonthsAgo: 3 },
  { key: "ivan.petrenko", firstName: "Ivan", lastName: "Petrenko", gender: "male", nationality: "Ukrainian", countryOfResidence: "Poland", cityOfResidence: "Kraków", birthYear: 1999, consultant: "amira.haddad", stage: "visa", lastGraduated: "bachelor", target: "master", field: "Software Engineering", school: "Lviv Polytechnic National University", graduationYear: 2022, gpa: 3.44, germanLevel: "B1", englishLevel: "C1", nativeLanguage: "Ukrainian", joinedMonthsAgo: 6 },
  { key: "hana.ali", firstName: "Hana", lastName: "Ali", gender: "female", nationality: "Jordanian", countryOfResidence: "Jordan", cityOfResidence: "Amman", birthYear: 2003, consultant: "amira.haddad", stage: "preparing", lastGraduated: "high_school", target: "bachelor", field: "Scientific stream", school: "Amman Baccalaureate School", graduationYear: 2024, gpa: 3.68, germanLevel: "A2", englishLevel: "C1", nativeLanguage: "Arabic", joinedMonthsAgo: 2 },
  { key: "raj.patel", firstName: "Raj", lastName: "Patel", gender: "male", nationality: "Indian", countryOfResidence: "India", cityOfResidence: "Ahmedabad", birthYear: 2001, consultant: "amira.haddad", stage: "lead", lastGraduated: "bachelor", target: "master", field: "Civil Engineering", school: "Gujarat Technological University", graduationYear: 2024, gpa: 3.21, germanLevel: "A1", englishLevel: "C1", nativeLanguage: "Gujarati", joinedMonthsAgo: 1 },
];

export interface DemoProgram {
  university: string;
  program: string;
  city: string;
  state: string;
  website: string;
  degree: EducationLevel;
  // Ausbildung offers pay a monthly training salary.
  monthlySalary?: number;
}

// Real, public German institutions; the programme names are typical, not a
// claim about a specific current offering.
export const PROGRAMS: Record<
  "master" | "bachelor" | "doctorate" | "apprentice",
  DemoProgram[]
> = {
  master: [
    {
      university: "Technische Universität München",
      program: "M.Sc. Informatics",
      city: "München",
      state: "Bayern",
      website: "https://www.tum.de",
      degree: "master",
    },
    {
      university: "RWTH Aachen University",
      program: "M.Sc. Mechanical Engineering",
      city: "Aachen",
      state: "Nordrhein-Westfalen",
      website: "https://www.rwth-aachen.de",
      degree: "master",
    },
    {
      university: "Technische Universität Berlin",
      program: "M.Sc. Electrical Engineering",
      city: "Berlin",
      state: "Berlin",
      website: "https://www.tu.berlin",
      degree: "master",
    },
    {
      university: "Universität Stuttgart",
      program: "M.Sc. Data Science",
      city: "Stuttgart",
      state: "Baden-Württemberg",
      website: "https://www.uni-stuttgart.de",
      degree: "master",
    },
    {
      university: "Technische Universität Dresden",
      program: "M.Sc. Environmental Engineering",
      city: "Dresden",
      state: "Sachsen",
      website: "https://tu-dresden.de",
      degree: "master",
    },
    {
      university: "Universität Mannheim",
      program: "M.Sc. Economics",
      city: "Mannheim",
      state: "Baden-Württemberg",
      website: "https://www.uni-mannheim.de",
      degree: "master",
    },
    {
      university: "Universität Hamburg",
      program: "M.A. International Relations",
      city: "Hamburg",
      state: "Hamburg",
      website: "https://www.uni-hamburg.de",
      degree: "master",
    },
    {
      university: "Universität Leipzig",
      program: "M.Sc. Biotechnology",
      city: "Leipzig",
      state: "Sachsen",
      website: "https://www.uni-leipzig.de",
      degree: "master",
    },
  ],
  bachelor: [
    {
      university: "Studienkolleg der TU Berlin",
      program: "T-Kurs (technical foundation year)",
      city: "Berlin",
      state: "Berlin",
      website: "https://www.tu.berlin",
      degree: "bachelor",
    },
    {
      university: "Karlsruher Institut für Technologie",
      program: "B.Sc. Computer Science",
      city: "Karlsruhe",
      state: "Baden-Württemberg",
      website: "https://www.kit.edu",
      degree: "bachelor",
    },
    {
      university: "Hochschule München",
      program: "B.Eng. Mechatronics",
      city: "München",
      state: "Bayern",
      website: "https://hm.edu",
      degree: "bachelor",
    },
    {
      university: "Universität zu Köln",
      program: "B.Sc. Business Administration",
      city: "Köln",
      state: "Nordrhein-Westfalen",
      website: "https://www.uni-koeln.de",
      degree: "bachelor",
    },
    {
      university: "Goethe-Universität Frankfurt",
      program: "B.A. Sociology",
      city: "Frankfurt am Main",
      state: "Hessen",
      website: "https://www.uni-frankfurt.de",
      degree: "bachelor",
    },
  ],
  doctorate: [
    {
      university: "Max-Planck-Institut für Eisenforschung (with RWTH Aachen)",
      program: "Doctoral position, Materials Science",
      city: "Düsseldorf",
      state: "Nordrhein-Westfalen",
      website: "https://www.mpie.de",
      degree: "doctorate",
    },
    {
      university: "Friedrich-Alexander-Universität Erlangen-Nürnberg",
      program: "Dr.-Ing. Materials Science",
      city: "Erlangen",
      state: "Bayern",
      website: "https://www.fau.de",
      degree: "doctorate",
    },
  ],
  apprentice: [
    {
      university: "Klinikum Nürnberg (training employer)",
      program: "Ausbildung Pflegefachfrau/-mann",
      city: "Nürnberg",
      state: "Bayern",
      website: "https://www.klinikum-nuernberg.de",
      degree: "apprentice",
      monthlySalary: 1340,
    },
    {
      university: "Stadtwerke Hannover (training employer)",
      program: "Ausbildung Elektroniker/-in",
      city: "Hannover",
      state: "Niedersachsen",
      website: "https://www.enercity.de",
      degree: "apprentice",
      monthlySalary: 1150,
    },
    {
      university: "IHK-registered IT company, Köln",
      program: "Ausbildung Fachinformatiker/-in Anwendungsentwicklung",
      city: "Köln",
      state: "Nordrhein-Westfalen",
      website: "https://www.ihk.de",
      degree: "apprentice",
      monthlySalary: 1100,
    },
    {
      university: "Hotel group, Berlin",
      program: "Ausbildung Hotelfachfrau/-mann",
      city: "Berlin",
      state: "Berlin",
      website: "https://www.ihk.de",
      degree: "apprentice",
      monthlySalary: 1050,
    },
    {
      university: "Automotive supplier, Stuttgart",
      program: "Ausbildung Mechatroniker/-in",
      city: "Stuttgart",
      state: "Baden-Württemberg",
      website: "https://www.ihk.de",
      degree: "apprentice",
      monthlySalary: 1200,
    },
  ],
};

export interface DemoCourse {
  key: string;
  consultant: DemoConsultant["key"];
  name: string;
  description: string;
  level: string;
  schedule: string;
  // Relative to "now", in days.
  startOffsetDays: number;
  durationDays: number;
  // Which student stages are enrolled.
  stages: DemoStage[];
  // Plus students with at most this German level, if set.
  maxGerman?: DemoStudent["germanLevel"];
}

export const COURSES: DemoCourse[] = [
  {
    key: "german-a1",
    consultant: "amira.haddad",
    name: "German A1 – Intensive (online)",
    description:
      "Beginner German, 4 sessions per week, Goethe A1 exam preparation included.",
    level: "A1",
    schedule: "Mon–Thu 17:00–18:30 CET",
    startOffsetDays: -20,
    durationDays: 70,
    stages: [],
    maxGerman: "A1",
  },
  {
    key: "german-a2-b1",
    consultant: "amira.haddad",
    name: "German A2/B1 – Evening course",
    description:
      "Grammar and conversation for everyday life and the visa interview.",
    level: "A2–B1",
    schedule: "Tue & Thu 18:30–20:00 CET",
    startOffsetDays: -60,
    durationDays: 120,
    stages: ["preparing"],
  },
  {
    key: "testdaf-prep",
    consultant: "amira.haddad",
    name: "TestDaF / DSH preparation",
    description:
      "Exam strategy, academic writing and mock tests for university-level German.",
    level: "B2–C1",
    schedule: "Sat 10:00–13:00 CET",
    startOffsetDays: -45,
    durationDays: 90,
    stages: ["applied", "admitted"],
  },
  {
    key: "uni-assist-workshop",
    consultant: "lena.hartmann",
    name: "uni-assist & application documents workshop",
    description:
      "Certified copies, VPD, motivation letter and CV in German format.",
    level: "All levels",
    schedule: "Every second Wed 16:00–17:30 CET",
    startOffsetDays: -120,
    durationDays: 150,
    stages: ["preparing", "applied"],
  },
  {
    key: "visa-bootcamp",
    consultant: "selin.aydin",
    name: "Student visa & blocked account bootcamp",
    description:
      "Sperrkonto, health insurance, embassy appointment and document checklist.",
    level: "All levels",
    schedule: "Mon 15:00–16:30 CET",
    startOffsetDays: -30,
    durationDays: 42,
    stages: ["admitted", "visa"],
  },
  {
    key: "arrival-orientation",
    consultant: "marco.weber",
    name: "Arrival in Germany: orientation programme",
    description:
      "Anmeldung, bank account, residence permit and student jobs – first 90 days.",
    level: "All levels",
    schedule: "Fri 14:00–15:30 CET",
    startOffsetDays: -150,
    durationDays: 120,
    stages: ["enrolled"],
  },
];

export const DOCUMENT_TYPES: { code: string; name: string }[] = [
  { code: "passport", name: "Passport" },
  { code: "diploma", name: "Diploma / degree certificate" },
  { code: "transcript", name: "Transcript of records" },
  { code: "language_certificate", name: "Language certificate" },
  { code: "cv", name: "Curriculum vitae" },
  { code: "motivation_letter", name: "Motivation letter" },
];

export const COUNTRIES: { code: string; nameEn: string; nameTr: string }[] = [
  { code: "DE", nameEn: "Germany", nameTr: "Almanya" },
  { code: "AT", nameEn: "Austria", nameTr: "Avusturya" },
  { code: "NL", nameEn: "Netherlands", nameTr: "Hollanda" },
];

// Languages the seed links to student profiles. Inserted only if missing
// (same names as scripts/seed-languages.ts).
export const LANGUAGE_NAMES = [
  "German",
  "English",
  "Turkish",
  "Arabic",
  "Persian (Farsi)",
  "Spanish",
  "Portuguese",
  "Vietnamese",
  "Tamil",
  "Urdu",
  "Indonesian",
  "Japanese",
  "Korean",
  "Ukrainian",
  "Amharic",
  "Gujarati",
];
