import '@testing-library/jest-dom/vitest'

// Unit tests describe the real app. The practice copy's deployment sets this
// switch for its own build, which ran these same tests and changed what they
// saw (real client emails are always off there). Tests that are about the
// practice copy turn it on themselves.
delete process.env.NEXT_PUBLIC_PRACTICE_COPY
