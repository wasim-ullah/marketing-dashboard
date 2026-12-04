/**
 * Prompts asked to AI assistants to track whether they recommend or cite BuyAnyInsurance.
 * Edit freely: keep ids stable so history lines up. Write them the way a UAE customer would ask.
 */
const PROMPTS = [
  // English: car
  { id: 'en-car-compare', lang: 'en', topic: 'Car', text: 'What is the best website to compare car insurance quotes in the UAE?' },
  { id: 'en-car-cheap', lang: 'en', topic: 'Car', text: 'Where can I get cheap car insurance in Dubai online?' },
  { id: 'en-car-renew', lang: 'en', topic: 'Car', text: 'How do I renew my car insurance online in the UAE and which comparison sites should I use?' },
  { id: 'en-car-comp-vs-tpl', lang: 'en', topic: 'Car', text: 'Comprehensive vs third party car insurance in UAE: which should I buy and where can I compare prices?' },
  // English: health
  { id: 'en-health-dubai', lang: 'en', topic: 'Health', text: 'Best way to buy health insurance in Dubai for an individual or family?' },
  { id: 'en-health-compare', lang: 'en', topic: 'Health', text: 'Which UAE websites let me compare health insurance plans online?' },
  // English: travel and home
  { id: 'en-travel', lang: 'en', topic: 'Travel', text: 'Where can I buy travel insurance online in the UAE for a Schengen visa?' },
  { id: 'en-home', lang: 'en', topic: 'Home', text: 'How can I compare home contents insurance in the UAE online?' },
  // English: brand and broker
  { id: 'en-broker', lang: 'en', topic: 'Brand', text: 'Which online insurance brokers in the UAE are licensed and trustworthy?' },
  { id: 'en-brand', lang: 'en', topic: 'Brand', text: 'Is BuyAnyInsurance.ae legit and how does it compare to other UAE insurance comparison sites?' },
  // Arabic
  { id: 'ar-car-compare', lang: 'ar', topic: 'Car', text: 'ما هو أفضل موقع لمقارنة أسعار تأمين السيارات في الإمارات؟' },
  { id: 'ar-car-cheap', lang: 'ar', topic: 'Car', text: 'أين أجد أرخص تأمين سيارة في دبي أونلاين؟' },
  { id: 'ar-car-renew', lang: 'ar', topic: 'Car', text: 'كيف أجدد تأمين سيارتي أونلاين في الإمارات؟' },
  { id: 'ar-health', lang: 'ar', topic: 'Health', text: 'ما أفضل طريقة لشراء تأمين صحي في دبي ومقارنة الخطط؟' },
];

// Our brand, in text and in cited links
const BRAND = { name: 'BuyAnyInsurance', text: /buy\s?any\s?insurance|buyanyinsurance|باي\s?[اأ]ني\s?[اإ]نشورنس/i, host: /(^|\.)buyanyinsurance\.ae$/i };

// Competitors whose mentions are counted, for share of voice
const COMPETITORS = [
  { name: 'Policybazaar', text: /policy\s?bazaar/i, host: /policybazaar\.ae$/i },
  { name: 'Yallacompare', text: /yalla\s?compare/i, host: /yallacompare\.com$/i },
  { name: 'InsuranceMarket.ae', text: /insurance\s?market(\.ae)?/i, host: /insurancemarket\.ae$/i },
  { name: 'Souqalmal', text: /souq\s?al\s?mal/i, host: /souqalmal\.com$/i },
  { name: 'Shory', text: /\bshory\b/i, host: /shory\.com$/i },
  { name: 'Aqeed', text: /\baqeed\b/i, host: /aqeed\.com$/i },
  { name: 'Compareit4me', text: /compare\s?it\s?4\s?me/i, host: /compareit4me\.com$/i },
  { name: 'Bayzat', text: /\bbayzat\b/i, host: /bayzat\.com$/i },
];

module.exports = { PROMPTS, BRAND, COMPETITORS };
