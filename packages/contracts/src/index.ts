export function isTimestampRevision(value: string): boolean {
  const match = /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})[T ](?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2})(?:\.\d+)?(?<zone>Z|[+-](?:(?:0\d|1[0-3])(?::?\d{2})?|14(?::?00)?))$/i.exec(value);
  if (!match?.groups) return false;

  const year = Number(match.groups.year);
  const month = Number(match.groups.month);
  const day = Number(match.groups.day);
  const hour = Number(match.groups.hour);
  const minute = Number(match.groups.minute);
  const second = Number(match.groups.second);
  const zone = match.groups.zone!;
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  if (zone.toUpperCase() !== 'Z') {
    const offset = zone.slice(1).replace(':', '');
    if (offset.length === 4 && Number(offset.slice(2)) > 59) return false;
  }

  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  // PostgreSQL accepts hour-only offsets after either separator. Date.parse is inconsistent here.
  return day >= 1 && day <= daysInMonth[month - 1]!;
}


export interface Skill {
  name: string;
  level: number;
  category: string;
}

export interface ExperienceItem {
  type: string;
  title: string;
  organization: string;
  location: string | null;
  startDate: string;
  endDate: string | null;
  description: string;
  logoUrl: string | null;
  skills: string[];
}

export interface SocialLink {
  platform: string;
  url: string;
}

export type AvailabilityStatus = 'available' | 'busy' | 'unavailable';

export interface AboutData {
  fullName: string;
  tagline: string | null;
  roles: string[];
  shortBio: string | null;
  bio: string;
  email: string;
  location: string | null;
  avatarUrl: string | null;
  resumeUrl: string | null;
  availabilityStatus: AvailabilityStatus | null;
  skills: Skill[];
  experience: ExperienceItem[];
  socialLinks: SocialLink[];
  updatedAt: string;
}

export interface ProjectImage {
  id: string;
  url: string;
  order: number;
  alt: string | null;
  caption: string | null;
}

export interface ProjectListItem {
  id: string;
  title: string;
  slug: string;
  summary: string;
  category: string;
  techStack: string[] | null;
  liveUrl: string | null;
  repoUrl: string | null;
  imageUrl: string | null;
  featured: boolean;
  createdAt: string;
  updatedAt: string;
  images: ProjectImage[];
}

export interface ProjectDetailImage {
  id: string;
  projectId: string;
  url: string;
  key: string | null;
  order: number;
  caption: string | null;
  alt: string | null;
  createdAt: string;
}

export interface ProjectDetail {
  id: string;
  title: string;
  slug: string;
  summary: string;
  description: string;
  content: string | null;
  category: string;
  techStack: string[] | null;
  liveUrl: string | null;
  repoUrl: string | null;
  imageUrl: string | null;
  featured: boolean;
  createdAt: string;
  updatedAt: string;
  projectDate: string | null;
  images: ProjectDetailImage[];
}

export interface ProjectsMeta {
  total: number;
  featured: number;
}

export interface ProjectsResponse {
  projects: ProjectListItem[];
  meta: ProjectsMeta;
}

export interface ProfileLink {
  id: string;
  label: string;
  url: string;
  icon: string | null;
  visible: boolean;
  order: number;
  createdAt: string;
  updatedAt: string;
}

export interface Blog {
  id: string;
  url: string;
  title: string;
  description: string | null;
  imageUrl: string | null;
  source: string;
  category: string | null;
  publishedAt: string;
}

export interface BlogsResponse {
  blogs: Blog[];
  meta: { total: number };
}

export interface Achievement {
  id: string;
  name: string;
  location: string;
  monthYear: string;
  photos: string[];
  description: string;
  externalUrl: string | null;
  order: number;
  createdAt: string;
}

export interface AchievementsResponse {
  achievements: Achievement[];
  meta: { total: number };
}

export interface GuestbookUser {
  name: string | null;
  image: string | null;
}

export interface GuestbookEntry {
  id: string;
  message: string;
  createdAt: string;
  user: GuestbookUser;
}

export interface GuestbookResponse {
  entries: GuestbookEntry[];
}

export interface MessagePayload {
  content: string;
  turnstileToken: string;
  timezone?: string;
}

export interface MessageError {
  message: string;
  code?: string;
}

export interface MessageResponse {
  success: boolean;
  error?: MessageError;
}

export interface ContactSubmissionInput {
  name: string;
  email: string;
  subject?: string;
  message: string;
  turnstileToken?: string;
  timezone?: string;
}

export interface BookingSlotItem {
  id: string;
  date: string;
  startTime: string;
  endTime: string;
  duration: number;
}

export type BookingAvailability = Record<string, BookingSlotItem[]>;

export interface BookingSubmissionInput {
  slotId: string;
  name: string;
  email: string;
  phone?: string;
  notes?: string;
  turnstileToken?: string;
  timezone?: string;
}

export interface BookingResult {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  notes: string | null;
  status: string;
  date: string;
  time: string;
  duration: number;
  createdAt: string;
}

export interface ApiSuccessEnvelope<T = unknown> {
  success: true;
  data: T;
  message?: string;
}

export interface ApiErrorEnvelope {
  success: false;
  error: {
    message: string;
    code?: string;
    details?: unknown;
  };
}

export type ApiEnvelope<T = unknown> = ApiSuccessEnvelope<T> | ApiErrorEnvelope;

export type {
  ProjectListItem as Project,
};

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogService =
  | 'admin'
  | 'public-astro'
  | 'links-astro'
  | 'ngl-svelte'
  | 'rag-service';

export const LOG_LEVEL_SEVERITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogEntryInput {
  timestamp: string;
  level: LogLevel;
  service: LogService;
  message: string;
  context?: Record<string, unknown>;
  errorName?: string;
  errorMessage?: string;
  errorStack?: string;
  correlationId?: string;
  durationMs?: number;
  route?: string;
  statusCode?: number;
}

export interface LogIngestRequest {
  entries: LogEntryInput[];
}

export interface LogIngestResult {
  accepted: number;
  stored: number;
}

export interface LogCaptureSettings {
  minLevel: LogLevel;
  enabled: boolean;
  serviceOverrides: Partial<Record<LogService, LogLevel>>;
  retentionDays: Record<LogLevel, number>;
}

export function meetsLevel(entryLevel: LogLevel, threshold: LogLevel): boolean {
  return LOG_LEVEL_SEVERITY[entryLevel] >= LOG_LEVEL_SEVERITY[threshold];
}

export function effectiveLevelFor(
  service: LogService,
  settings: Pick<LogCaptureSettings, 'minLevel' | 'serviceOverrides'>
): LogLevel {
  return settings.serviceOverrides[service] ?? settings.minLevel;
}
