// Journey profiles. The four fixtures are AdTest test pages that imitate the *shape* of a
// social discovery path (feed, article, video description, comment thread). They carry no
// platform logos, names or identity, and every page is labelled SIMULATED.
export const SITE = 'http://127.0.0.1:8793';
export const SMARTLINK = 'http://127.0.0.1:8792/sl/attr';   // authorised smartlink fixture (carries UTM params)
export const CAMPAIGN = 'sim_spring';
export const PROFILES = {
  facebook: { label: 'Social feed fixture', path: '/social/facebook', steps: [], cta: 'Learn more', utm_source: 'sim_feed' },
  blogspot: { label: 'Blog article fixture', path: '/social/blogspot', steps: ['Read the full article'], cta: 'Get the app', utm_source: 'sim_blog' },
  youtube: { label: 'Video page fixture', path: '/social/youtube', steps: ['Show more'], cta: 'Visit offer', utm_source: 'sim_video' },
  reddit: { label: 'Community discussion fixture', path: '/social/reddit', steps: ['Comments (12)'], cta: 'View offer', utm_source: 'sim_community' },
};
export const hrefFor = p => `${SMARTLINK}?${new URLSearchParams({ utm_source: p.utm_source, utm_medium: 'social', utm_campaign: CAMPAIGN })}`;
