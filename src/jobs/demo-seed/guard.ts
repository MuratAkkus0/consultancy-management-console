// Production safety rail for the demo seed scripts: writing demo data into a
// production database must be an explicit decision at run time.
export const assertRunAllowed = (env: NodeJS.ProcessEnv = process.env) => {
  if (
    env.NODE_ENV === "production" &&
    env.DEMO_SEED_ALLOW_PRODUCTION !== "true"
  ) {
    throw new Error(
      "NODE_ENV=production: set DEMO_SEED_ALLOW_PRODUCTION=true to run the demo seed scripts here.",
    );
  }
};
