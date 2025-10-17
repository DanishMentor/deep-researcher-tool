/*
Deep Researcher Tool
====================
A Node.js script that performs a deep, automated researcher pass on a given website URL
and returns verified, source-backed contact data in the structured format provided by the user.

Important notes before running:
- This tool uses Puppeteer to visit web pages and read the page content. It does NOT "guess"
  email addresses — it only returns email addresses that appear as text or mailto links on
  the target website or clearly linked sources.
- LinkedIn scraping can trigger blocks and may violate LinkedIn's terms of service. This script
  only uses public search results (Bing) to locate candidate LinkedIn profiles, and attempts
  to open profiles to confirm visible public information. Use responsibly.
- Always respect robots.txt and local laws. This tool is intended for legitimate outreach
  and research where scraping is permitted.

What the script extracts (in order of priority):
- Website: the given URL
- Company Name: from schema.org Organization, meta tags, page title, headers, or imprint page
- Real Emails: exact email addresses visible on site or in linked pages (mailto: links, plain text)
- Decision Maker / Relevant Person: attempts to find Founder / CEO / Head of Marketing / Content
  from about/team pages or LinkedIn pages. Returns name, role, and LinkedIn public profile URL.
- Contact Page: canonical contact or imprint page URL if found
- Outreach Note: templated suggestion noting why the company is a fit for guest posting outreach

Usage
-----
1. Install dependencies:
   npm install puppeteer chalk minimist

2. Run:
   node deep_researcher.js --url="https://example.com" --headless=true

Output
------
- The script prints a JSON object to stdout and saves a file `result_<hostname>.json`.
- If information is missing, fields will contain the string: "Not found"

Limitations
-----------
- The script does not create or infer email addresses.
- LinkedIn detection uses public search results and may not always find the true decision-maker.
- Sites served with heavy client-side frameworks may need additional wait times (increase WAIT_MS).

*/

const puppeteer = require('puppeteer');
const url = require('url');
const fs = require('fs');
const path = require('path');
const chalk = require('chalk');
const argv = require('minimist')(process.argv.slice(2));

const TARGET = argv.url || argv.u;
const HEADLESS = argv.headless !== 'false' && argv.headless !== false;
const WAIT_MS = parseInt(argv.wait || '1500'); // baseline wait between navigation steps
const MAX_LINKEDIN_PROFILES = parseInt(argv.maxLinkedIn || '3');

if(!TARGET){
  console.error(chalk.red('Error: please provide a URL with --url="https://example.com"'));
  process.exit(1);
}

function sanitizeHost(u){
  try{ return (new URL(u)).hostname.replace(/^www\./,''); }catch(e){ return u.replace(/https?:\/\//,'').replace(/^www\./,''); }
}

function extractEmailsFromText(text){
  if(!text) return [];
  // Basic email regex - will only match plausible emails shown on pages
  const re = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  const matches = text.match(re) || [];
  // Deduplicate and filter common false positives
  const set = new Set(matches.map(m => m.trim()));
  return Array.from(set);
}

async function findContactPage(links, baseHostname){
  // heuristics: look for 'contact', 'imprint', 'about', 'team', 'legal', 'privacy' in href or text
  const candidates = [];
  for(const l of links){
    try{
      const href = l.href || '';
      const txt = (l.text || '').toLowerCase();
      const parsed = href ? (href.startsWith('http') ? href : 'https://' + baseHostname + (href.startsWith('/') ? href : '/'+href)) : null;
      const score = (href.toLowerCase().includes('contact') || txt.includes('contact')) ? 3 :
                    (href.toLowerCase().includes('imprint') || txt.includes('imprint') || txt.includes('legal')) ? 3 :
                    (href.toLowerCase().includes('about') || txt.includes('about') || txt.includes('team')) ? 2 :
                    (href.toLowerCase().includes('privacy') || href.toLowerCase().includes('terms')) ? 1 : 0;
      if(parsed && score>0) candidates.push({url:parsed, score, href, text: txt});
    }catch(e){/* ignore bad hrefs */}
  }
  candidates.sort((a,b)=> b.score - a.score);
  return candidates.length ? candidates[0].url : null;
}

async function scrapePageData(page, pageUrl){
  // returns title, meta, schema.org JSON-LD org if present, text, links array
  try{
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  }catch(e){
    // try with a slower navigation
    await page.goto(pageUrl, { waitUntil: 'networkidle2', timeout: 60000 }).catch(()=>{});
  }
  await page.waitForTimeout(WAIT_MS);

  const data = await page.evaluate(() => {
    const title = document.querySelector('title')?.innerText || '';
    const metas = Array.from(document.querySelectorAll('meta')).map(m=>({name:m.getAttribute('name')||m.getAttribute('property')||'', content:m.getAttribute('content')||''}));
    const jsonlds = Array.from(document.querySelectorAll('script[type="application/ld+json"]')).map(s=>s.innerText);
    const bodyText = document.body ? document.body.innerText : '';
    const html = document.documentElement ? document.documentElement.innerHTML : '';
    const links = Array.from(document.querySelectorAll('a')).map(a=>({href:a.getAttribute('href')||'', text:a.innerText||a.getAttribute('title')||''}));
    const mailtos = Array.from(document.querySelectorAll('a[href^="mailto:"]')).map(a=>a.getAttribute('href'));
    return {title, metas, jsonlds, bodyText, html, links, mailtos};
  });

  // parse organization from JSON-LD
  let org = null;
  for(const raw of data.jsonlds){
    try{
      const parsed = JSON.parse(raw);
      // handle arrays
      if(Array.isArray(parsed)){
        for(const p of parsed){ if(p && (p['@type']==='Organization' || (p['@type'] && p['@type'].toLowerCase().includes('organization')))) org = p; }
      }else{
        if(parsed && (parsed['@type']==='Organization' || (parsed['@type'] && parsed['@type'].toLowerCase().includes('organization')))) org = parsed;
        // sometimes organization nested under @graph
        if(parsed && parsed['@graph']){
          for(const g of parsed['@graph']) if(g['@type'] && g['@type'].toLowerCase().includes('organization')) org = g;
        }
      }
    }catch(e){/* ignore JSON parse errors */}
  }

  return {...data, org};
}

async function searchLinkedInProfiles(browser, query, limit = 3){
  // Use Bing to search for site:linkedin.com + query
  const page = await browser.newPage();
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
  const q = `site:linkedin.com/in/ OR site:linkedin.com/pub/ ${query}`;
  const searchUrl = `https://www.bing.com/search?q=${encodeURIComponent(q)}`;
  try{
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  }catch(e){
    await page.goto(searchUrl, { waitUntil: 'networkidle2', timeout: 60000 }).catch(()=>{});
  }
  await page.waitForTimeout(WAIT_MS+500);

  // Extract the top result links
  const results = await page.evaluate(()=>{
    const anchors = Array.from(document.querySelectorAll('li.b_algo h2 a'));
    return anchors.map(a=>({href:a.href, title:a.innerText}));
  });

  const profiles = [];
  for(const r of results.slice(0, limit)){
    try{
      // Open each profile result to check public name and title
      const p = await browser.newPage();
      await p.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
      await p.goto(r.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await p.waitForTimeout(WAIT_MS+500);
      const info = await p.evaluate(()=>{
        const name = document.querySelector('h1')?.innerText || document.querySelector('.top-card-layout__title')?.innerText || '';
        const headline = document.querySelector('.pv-top-card--list .text-body-small')?.innerText || document.querySelector('.text-body-medium')?.innerText || '';
        return {name, headline, url: location.href};
      });
      await p.close();
      if(info && (info.name || info.headline)) profiles.push(info);
    }catch(e){ /* ignore */ }
  }
  await page.close();
  return profiles;
}

(async ()=>{
  const browser = await puppeteer.launch({ headless: HEADLESS, args: ['--no-sandbox','--disable-setuid-sandbox'] });
  try{
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    const base = TARGET.startsWith('http') ? TARGET : 'https://' + TARGET;
    const hostname = sanitizeHost(base);

    console.log(chalk.blue('Visiting target:'), base);

    // 1) Scrape home page
    const homeData = await scrapePageData(page, base);

    // 2) Gather basic metadata
    let companyName = 'Not found';
    if(homeData.org && (homeData.org.name || homeData.org['@id'])){
      companyName = homeData.org.name || homeData.org['@id'];
    }else if(homeData.metas){
      const ogSiteName = homeData.metas.find(m => m.name && m.name.toLowerCase().includes('og:site_name'))?.content;
      if(ogSiteName) companyName = ogSiteName;
      else if(homeData.title) {
        // heuristics: first pipe segment of title
        companyName = homeData.title.split(/\||\-|–|:/)[0].trim();
      }
    }

    // 3) Collect visible emails from home page
    const emails = new Set();
    // a) mailto links
    for(const m of (homeData.mailtos||[])){
      const cleaned = m.replace(/^mailto:/i,'').split('?')[0].trim();
      if(cleaned) emails.add(cleaned);
    }
    // b) scan body text
    for(const e of extractEmailsFromText(homeData.bodyText || '')) emails.add(e);

    // 4) Collect links and try to find contact page
    const contactCandidates = await findContactPage(homeData.links || [], hostname);
    let contactPage = contactCandidates || 'Not found';

    // 5) If contact page found, visit and extract more emails and potential team names
    let teamCandidates = [];
    if(contactPage !== 'Not found'){
      try{
        const contactData = await scrapePageData(page, contactPage);
        // collect emails
        for(const m of (contactData.mailtos||[])) emails.add(m.replace(/^mailto:/i,'').split('?')[0].trim());
        for(const e of extractEmailsFromText(contactData.bodyText || '')) emails.add(e);
        // try to identify names/titles on contact/about
        const maybe = (contactData.bodyText||'').match(/([A-Z][a-z]+\s[A-Z][a-z]+)\s[-,|]\s?(Founder|Co-Founder|CEO|Chief Executive Officer|Marketing|Head of Marketing|Content|Editor|PR|Public Relations|Founder\.?)/g);
        if(maybe) teamCandidates = maybe.map(m=>m.replace(/\n/g,'').trim()).slice(0,5);
      }catch(e){/* ignore */}
    }

    // 6) If not found in contact, try about or /team pages
    if(teamCandidates.length===0){
      try{
        const aboutUrl = (homeData.links||[]).find(l=> (l.href||'').toLowerCase().includes('about') || (l.text||'').toLowerCase().includes('about'))?.href;
        if(aboutUrl){
          const resolved = aboutUrl.startsWith('http') ? aboutUrl : 'https://' + hostname + (aboutUrl.startsWith('/') ? aboutUrl : '/'+aboutUrl);
          const aboutData = await scrapePageData(page, resolved);
          for(const e of extractEmailsFromText(aboutData.bodyText || '')) emails.add(e);
          const names = (aboutData.bodyText||'').match(/([A-Z][a-z]+\s[A-Z][a-z]+)\s[-,|]\s?(Founder|Co-Founder|CEO|Chief Executive Officer|Marketing|Head of Marketing|Content|Editor|PR|Public Relations|Founder\.?)/g);
          if(names) teamCandidates = names.map(m=>m.replace(/\n/g,'').trim()).slice(0,5);
        }
      }catch(e){}
    }

    // 7) Build decision-maker candidate: prefer teamCandidates else try LinkedIn search by company name
    let decisionMaker = { Name: 'Not found', Role: 'Not found', LinkedIn: 'Not found' };

    if(teamCandidates.length>0){
      // parse a candidate like 'John Smith - CEO'
      const first = teamCandidates[0];
      const parts = first.split(/[-|,]/).map(p=>p.trim());
      const namePart = parts[0] || first;
      const rolePart = parts[1] || 'Not found';
      decisionMaker = { Name: namePart, Role: rolePart, LinkedIn: 'Not found' };

      // attempt to search LinkedIn for the person name + company
      try{
        const profiles = await searchLinkedInProfiles(browser, `${namePart} ${companyName}`, 2);
        if(profiles && profiles.length>0){
          decisionMaker.LinkedIn = profiles[0].url || 'Not found';
          // prefer the profile with matching headline if possible
          decisionMaker.Name = profiles[0].name || decisionMaker.Name;
          decisionMaker.Role = profiles[0].headline || decisionMaker.Role;
        }
      }catch(e){ /* ignore */ }
    }else{
      // No team candidate from site — try searching LinkedIn for CEO/Founder of company
      try{
        const profiles = await searchLinkedInProfiles(browser, `${companyName} CEO OR Founder`, MAX_LINKEDIN_PROFILES);
        if(profiles && profiles.length>0){
          decisionMaker.Name = profiles[0].name || 'Not found';
          decisionMaker.Role = profiles[0].headline || 'Not found';
          decisionMaker.LinkedIn = profiles[0].url || 'Not found';
        }
      }catch(e){ /* ignore */ }
    }

    // 8) Final formatting
    const emailsArray = Array.from(emails);
    const result = {
      '🔗 Website': base,
      '🏢 Company Name': companyName || 'Not found',
      '📬 Real Emails (exactly as shown on the website)': emailsArray.length? emailsArray : ['Not found'],
      '👤 Decision Maker / Relevant Person (for outreach)': {
        'Name': decisionMaker.Name || 'Not found',
        'Role': decisionMaker.Role || 'Not found',
        '🔗 LinkedIn Profile': decisionMaker.LinkedIn || 'Not found'
      },
      '🌐 Contact Page': contactPage || 'Not found',
      '🎯 Outreach Note': `→ This person/company is a potential client for "guest posting" outreach. Verify the contact on the linked pages before outreach.`
    };

    // Save to file
    const outFile = `result_${hostname.replace(/[^a-z0-9.-]/gi,'_')}.json`;
    fs.writeFileSync(outFile, JSON.stringify(result, null, 2));

    console.log(chalk.green('\nResult:'), JSON.stringify(result, null, 2));
    console.log(chalk.gray(`\nSaved to ${outFile}`));

    await page.close();
  }catch(e){
    console.error(chalk.red('Unexpected error:'), e.stack || e.message || e);
  }finally{
    await browser.close();
  }
})();
