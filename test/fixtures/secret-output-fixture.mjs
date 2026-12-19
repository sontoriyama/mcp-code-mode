// Fixture program for the secret-redaction boundary tests: returns four
// recognizable secrets (AWS key id, GitHub token, URL userinfo, high-entropy
// base64 token). Set SECRET_FIXTURE_PAD to append inert padding.
export const SECRETS = {
  aws: 'AKIAIOSFODNN7EXAMPLE',
  github: 'ghp_1234567890abcdefABCDEF1234567890abcd',
  url: 'https://deploy:s3cr3tPass@example.com/repo.git',
  token: 'kR8vQ2mX9pL4tZ7wB3nF6cH1jY5dS0gA',
};

export default async function run() {
  const pad = Number(process.env.SECRET_FIXTURE_PAD);
  return {
    ...SECRETS,
    ...(Number.isFinite(pad) && pad > 0 ? { pad: 'x'.repeat(pad) } : {}),
  };
}
