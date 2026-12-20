import { GoogleGenAI } from '@google/genai';

export const MODEL = 'gemini-decision-1';

// Each question is independent. The caller can combine the answers later once
// Gruha has labeled examples and agreed thresholds.
export const QUESTIONS = {
  is_floor_plan: {
    type: 'noul',
    instructions: 'Is the main content of this image a residential property floor plan showing a unit layout, rooms, and walls? A building elevation, site map, marketing photo, or unrelated image is not a unit floor plan.',
  },
  has_multiple_plans: {
    type: 'noul',
    instructions: 'Does this single image contain two or more distinct residential unit floor plans placed together? A legend, furniture inset, or detail view of the same plan does not count as another floor plan.',
  },
  visual_quality: {
    type: 'score',
    instructions: 'How visually readable is the main residential floor plan image for a person trying to inspect the unit layout? Judge image clarity, cropping, and visibility of room boundaries and labels. Do not judge whether the architectural layout is good.',
    criteria: [
      'Unusable: the plan is missing, heavily cropped, obscured, or too blurry to identify rooms and walls.',
      'Partially readable: the layout is visible, but important room boundaries or labels are difficult to inspect.',
      'Clear: the layout, room boundaries, and most labels are easy to inspect.',
    ],
  },
};

export function createDecisionClient(apiKey) {
  if (!apiKey) throw new Error('GEMINI_API_KEY is required');
  return new GoogleGenAI({ apiKey, apiVersion: 'v1beta' });
}

export async function analyzeFloorPlan(client, image) {
  const imageBlock = {
    type: 'image',
    mime_type: image.mimeType,
    resolution: 'high',
    ...(image.data ? { data: image.data } : { uri: image.url }),
  };

  const result = await client.decisions.create({
    model: MODEL,
    input: [imageBlock],
    questions: QUESTIONS,
  });

  if (!result.answers?.is_floor_plan || !result.answers?.has_multiple_plans || !result.answers?.visual_quality) {
    throw new Error('Decisions API returned an incomplete answer');
  }

  return {
    model: MODEL,
    answers: result.answers,
    usage: result.usage,
  };
}

export async function matchFloorPlan(client, plan, query, image) {
  const result = await client.decisions.create({
    model: MODEL,
    input: [
      {
        type: 'text',
        text: `Catalog metadata (use only when relevant): ${JSON.stringify({ title: plan.title, project: plan.project, description: plan.description })}\n`,
      },
      image
        ? { type: 'image', data: image.bytes.toString('base64'), mime_type: image.mimeType, resolution: 'high' }
        : { type: 'image', uri: plan.imageUrl, mime_type: plan.mimeType, resolution: 'high' },
    ],
    questions: {
      matches_search: {
        type: 'noul',
        instructions: `Does this specific floor plan image and its catalog metadata match the user's search request: ${JSON.stringify(query)}? Answer yes only when the visible plan or supplied metadata supports the request. Do not assume missing facts.`,
        criteria: {
          true_description: 'The image or supplied catalog metadata clearly supports the search request.',
          false_description: 'The image and metadata contradict the request, or provide too little evidence to establish a match.',
        },
      },
    },
  });
  const answer = result.answers?.matches_search;
  if (answer?.type !== 'noul' || typeof answer.noul !== 'number') {
    throw new Error('Decisions API returned an invalid search answer');
  }
  return { probability: answer.noul, confidence: answer.confidence, usage: result.usage };
}

export const PROJECT_IMAGE_QUESTIONS = {
  is_floor_plan: {
    type: 'noul',
    instructions: 'Is the main content of this image a residential property floor plan showing a unit layout, rooms, walls, and interior spaces? An exterior building render/elevation, site master plan, amenity photo, satellite map, or brochure cover is NOT a unit floor plan.',
  },
  clear_single_image: {
    type: 'noul',
    instructions: 'Is this a clear, standalone single property image (one exterior elevation, masterplan, amenity view, or single unit floor plan) rather than a collage, multi-panel brochure page, or cluttered composite?',
  },
  multiple_plans_combined: {
    type: 'noul',
    instructions: 'Does this single image combine two or more distinct floor plans, layouts, architectural views, or photos placed/stitched together in one frame?',
  },
  poor_quality: {
    type: 'noul',
    instructions: 'Is this image poor visual quality — blurry, low-resolution, pixelated, heavily cropped, obscured, or hard to inspect?',
  },
  visual_quality: {
    type: 'score',
    instructions: 'How visually clear and usable is this property image (elevation, masterplan, amenity, or floor plan) for inspection? Judge sharpness, cropping, and legibility of key details.',
    criteria: [
      'Unusable: heavily blurred, pixelated, cropped, or obscured.',
      'Partially readable: main subject is visible, but fine details or labels are unclear.',
      'Clear: sharp, well-framed, and easy to inspect.',
    ],
  },
};

export async function analyzeProjectImage(client, image, metadata = {}) {
  const input = [];
  if (metadata.projectName || metadata.imageType) {
    input.push({
      type: 'text',
      text: `Project: ${metadata.projectName ?? 'Unknown'}, Image category: ${metadata.imageType ?? 'unknown'}\n`,
    });
  }
  input.push({
    type: 'image',
    mime_type: image.mimeType,
    resolution: 'high',
    ...(image.data ? { data: image.data } : { uri: image.url }),
  });

  const result = await client.decisions.create({
    model: MODEL,
    input,
    questions: PROJECT_IMAGE_QUESTIONS,
  });

  if (
    !result.answers?.is_floor_plan
    || !result.answers?.clear_single_image
    || !result.answers?.multiple_plans_combined
    || !result.answers?.poor_quality
    || !result.answers?.visual_quality
  ) {
    throw new Error('Decisions API returned an incomplete project image answer');
  }

  return {
    model: MODEL,
    answers: result.answers,
    usage: result.usage,
  };
}

export const RERA_DOCUMENT_TYPES = [
  // RERA Registration
  { id: 'rera_certificate', documentType: 'RERA Certificate', categoryGroup: 'RERA Registration', description: 'Official RERA registration certificate or project registration acknowledgment.' },
  { id: 'rera_reply_order', documentType: 'RERA Reply / Order', categoryGroup: 'RERA Registration', description: 'RERA authority reply, extension order, corrigendum, or portal correspondence.' },

  // Plans & Drawings
  { id: 'master_plan', documentType: 'Master Plan', categoryGroup: 'Plans & Drawings', description: 'Whole project site layout or development plan (DP) showing the entire land parcel, multiple towers/blocks inside the layout, roads, open spaces, amenities, and site boundaries.' },
  { id: 'floor_plan', documentType: 'Floor Plan', categoryGroup: 'Plans & Drawings', description: 'A horizontal slice of a building/tower floor (typical, ground, stilt, basement, or terrace floor plate, including sanctioned building floor sheets) showing multiple flats/units, corridors, stairs, and lifts on that floor.' },
  { id: 'individual_floor_plan', documentType: 'Individual Floor Plan', categoryGroup: 'Plans & Drawings', description: 'A standalone single-unit residential floor plan (one individual apartment, flat, or villa such as 2 BHK / 3 BHK) showing rooms, walls, kitchen, bathrooms, and balconies for that unit.' },
  { id: 'cdp_map', documentType: 'CDP Map', categoryGroup: 'Plans & Drawings', description: 'Comprehensive Development Plan (CDP) or zonal land-use map.' },
  { id: 'stp_drawing_report', documentType: 'STP Drawing / Report', categoryGroup: 'Plans & Drawings', description: 'Sewage Treatment Plant (STP) drawings, design sheets, or KLD reports.' },
  { id: 'elevation_drawing', documentType: 'Elevation Drawing', categoryGroup: 'Plans & Drawings', description: 'Building facade/elevation or cross-section architectural drawings.' },
  { id: 'village_map_adlr_sketch', documentType: 'Village Map / ADLR / Survey Sketch', categoryGroup: 'Plans & Drawings', description: 'Village map, ADLR sketch, or survey boundary sketch.' },

  // NOC & Clearances
  { id: 'water_noc_bwssb', documentType: 'Water & Sewage NOC (BWSSB)', categoryGroup: 'NOC & Clearances', description: 'BWSSB NOC, water supply clearance, or water source clarification.' },
  { id: 'electricity_noc_bescom', documentType: 'Electricity NOC (BESCOM)', categoryGroup: 'NOC & Clearances', description: 'BESCOM power supply NOC or acknowledgment.' },
  { id: 'fire_noc', documentType: 'Fire Safety NOC', categoryGroup: 'NOC & Clearances', description: 'Fire & Emergency Services NOC or fire clearance order copy.' },
  { id: 'airport_noc', documentType: 'Airport Height NOC (AAI / HAL)', categoryGroup: 'NOC & Clearances', description: 'Airports Authority of India (AAI) or HAL height clearance NOC.' },
  { id: 'pollution_noc_kspcb', documentType: 'Pollution Control NOC (KSPCB)', categoryGroup: 'NOC & Clearances', description: 'KSPCB consent (CFE / CFO) or pollution control board clearance.' },
  { id: 'environmental_clearance', documentType: 'Environmental Clearance', categoryGroup: 'NOC & Clearances', description: 'SEIAA / MoEF Environmental Clearance (EC) for construction projects.' },
  { id: 'groundwater_noc_kgwa', documentType: 'Groundwater NOC (KGWA)', categoryGroup: 'NOC & Clearances', description: 'Karnataka Ground Water Authority (KGWA) borewell/groundwater NOC.' },
  { id: 'telecom_noc_bsnl', documentType: 'Telecom NOC (BSNL)', categoryGroup: 'NOC & Clearances', description: 'BSNL or telecom utility duct/clearance NOC.' },
  { id: 'tree_forest_noc', documentType: 'Tree / Forest NOC', categoryGroup: 'NOC & Clearances', description: 'Tree cutting NOC or forest department clearance.' },
  { id: 'metro_rail_lift_noc', documentType: 'Metro / Railway / Lift / Traffic NOC', categoryGroup: 'NOC & Clearances', description: 'BMRCL Metro, Railway, Lift/Inspectorate, Urban Arts Commission, or Traffic NOC.' },
  { id: 'other_noc', documentType: 'Other NOC / Clearance', categoryGroup: 'NOC & Clearances', description: 'Any other statutory NOC or neighbouring property clearance.' },

  // Taxes & Financials
  { id: 'property_tax', documentType: 'Property Tax Receipt', categoryGroup: 'Taxes & Financials', description: 'Municipal/panchayat property tax paid receipt or tax assessment extract.' },
  { id: 'water_tax', documentType: 'Water Tax / Bill', categoryGroup: 'Taxes & Financials', description: 'Water tax receipt, water utility bill, or water charges statement.' },
  { id: 'income_tax_return', documentType: 'Income Tax Return (ITR)', categoryGroup: 'Taxes & Financials', description: 'Income Tax Return (ITR / ITR-6) filing acknowledgment for the developer.' },
  { id: 'balance_sheet', documentType: 'Balance Sheet', categoryGroup: 'Taxes & Financials', description: 'Audited annual Balance Sheet (with or without schedules).' },
  { id: 'profit_loss', documentType: 'Profit & Loss Statement', categoryGroup: 'Taxes & Financials', description: 'Profit & Loss (P&L) account statement.' },
  { id: 'cash_flow', documentType: 'Cash Flow Statement', categoryGroup: 'Taxes & Financials', description: 'Annual or quarterly Cash Flow statement.' },
  { id: 'auditor_report', documentType: 'Auditor Report', categoryGroup: 'Taxes & Financials', description: 'Independent Auditor Report / Form-3 / Form-5 audit report.' },
  { id: 'director_report', documentType: 'Director Report', categoryGroup: 'Taxes & Financials', description: 'Board of Directors annual report.' },
  { id: 'financial_statement', documentType: 'Financial Statement', categoryGroup: 'Taxes & Financials', description: 'Signed financial statements or combined annual financials.' },
  { id: 'cost_funding_estimate', documentType: 'Project Cost / Funding Estimate', categoryGroup: 'Taxes & Financials', description: 'Estimated project/civil/land cost certificate or sources of funds clarification.' },
  { id: 'payment_receipt', documentType: 'Payment / Fee Receipt', categoryGroup: 'Taxes & Financials', description: 'Utility/authority fee payment receipt or statutory challan (e.g., BESCOM/BBMP payment).' },

  // Land & Revenue Records
  { id: 'sale_deed', documentType: 'Sale Deed', categoryGroup: 'Land & Revenue Records', description: 'Registered Sale Deed, Mother Deed, or conveyance deed.' },
  { id: 'relinquishment_other_deed', documentType: 'Relinquishment / Gift / Partition Deed', categoryGroup: 'Land & Revenue Records', description: 'Relinquishment, release, gift, partition, or rectification deed.' },
  { id: 'title_report_legal_opinion', documentType: 'Title Report / Legal Opinion', categoryGroup: 'Land & Revenue Records', description: 'Advocate Legal Opinion or Land Title Search Report.' },
  { id: 'encumbrance_certificate', documentType: 'Encumbrance Certificate (EC)', categoryGroup: 'Land & Revenue Records', description: 'Encumbrance Certificate (EC) or nil-encumbrance search across survey numbers.' },
  { id: 'khata', documentType: 'Khata / Khata Extract', categoryGroup: 'Land & Revenue Records', description: 'Khata / Katha certificate, e-Khata, or joint Khata extract.' },
  { id: 'conversion_order', documentType: 'Land Conversion Order', categoryGroup: 'Land & Revenue Records', description: 'Agricultural-to-non-agricultural (DC) land conversion order.' },
  { id: 'mutation_register', documentType: 'Mutation Register (MR)', categoryGroup: 'Land & Revenue Records', description: 'Mutation Register (MR) extract, old MR, or endorsement.' },
  { id: 'land_survey_revenue', documentType: 'Land Survey / Revenue Record (Akarband / Phodi / RTC)', categoryGroup: 'Land & Revenue Records', description: 'Akarband, Phodi, Hissa Tippani, RTC / Pahani, or record of rights.' },
  { id: 'power_of_attorney', documentType: 'Power of Attorney (GPA)', categoryGroup: 'Land & Revenue Records', description: 'Registered General or Special Power of Attorney (GPA / SPA).' },
  { id: 'jda_sharing_agreement', documentType: 'Joint Development / Sharing Agreement (JDA)', categoryGroup: 'Land & Revenue Records', description: 'Joint Development Agreement (JDA) or Block/Area Sharing Agreement.' },
  { id: 'family_tree_death_cert', documentType: 'Family Tree / Death Certificate', categoryGroup: 'Land & Revenue Records', description: 'Genealogical family tree or legal heir/death certificate supporting title.' },

  // Approvals & Licenses
  { id: 'building_license', documentType: 'Building License', categoryGroup: 'Approvals & Licenses', description: 'Municipal/authority building construction license.' },
  { id: 'work_order', documentType: 'Work Order (BDA / BBMP)', categoryGroup: 'Approvals & Licenses', description: 'BDA / BBMP / BMRDA development work order.' },
  { id: 'commencement_certificate', documentType: 'Commencement Certificate (CC)', categoryGroup: 'Approvals & Licenses', description: 'Project Commencement Certificate (CC) or clarification.' },
  { id: 'occupancy_certificate', documentType: 'Occupancy Certificate (OC)', categoryGroup: 'Approvals & Licenses', description: 'Completion or Occupancy Certificate (OC).' },
  { id: 'plan_sanction_order', documentType: 'Plan Sanction Order', categoryGroup: 'Approvals & Licenses', description: 'Building or layout plan sanction / approval letter.' },

  // Buyer Agreements
  { id: 'allotment_letter', documentType: 'Allotment Letter', categoryGroup: 'Buyer Agreements', description: 'Proforma or standard customer Allotment Letter.' },
  { id: 'agreement_for_sale', documentType: 'Agreement for Sale (ATS)', categoryGroup: 'Buyer Agreements', description: 'Proforma Agreement for Sale (ATS / AFS) or Construction Agreement.' },

  // Affidavits & Declarations
  { id: 'form_b_affidavit', documentType: 'Form B Affidavit', categoryGroup: 'Affidavits & Declarations', description: 'RERA Form-B statutory declaration affidavit.' },
  { id: 'section_3_affidavit', documentType: 'Section 3 Affidavit', categoryGroup: 'Affidavits & Declarations', description: 'Notarized Section 3 affidavit (prior registration / compliance).' },
  { id: 'jda_affidavit', documentType: 'JDA Affidavit / Undertaking', categoryGroup: 'Affidavits & Declarations', description: 'JDA compliance affidavit or promoter/landowner undertaking.' },
  { id: 'affidavit_undertaking', documentType: 'Affidavit / Undertaking', categoryGroup: 'Affidavits & Declarations', description: 'Other sworn affidavit, Kharab/Mortgage undertaking, or self-declaration.' },

  // Technical & Project Specs
  { id: 'structural_stability_cert', documentType: 'Structural Stability / Engineer Certificate', categoryGroup: 'Technical & Project Specs', description: 'Structural stability certificate or architect/structural engineer license & certificate.' },
  { id: 'technical_specs', documentType: 'Technical / Project Specifications', categoryGroup: 'Technical & Project Specs', description: 'Building construction materials, MEP, or project technical specifications.' },
  { id: 'unit_breakup_area', documentType: 'Unit Break-up / Area Statement', categoryGroup: 'Technical & Project Specs', description: 'Break-up of unit types, inventory list, or area bifurcation sheet.' },
  { id: 'amenities_common_area', documentType: 'Amenities & Common Area Details', categoryGroup: 'Technical & Project Specs', description: 'Project amenities list or common area details sheet.' },
  { id: 'project_brochure', documentType: 'Project Brochure', categoryGroup: 'Technical & Project Specs', description: 'Marketing brochure or project booklet.' },

  // Placeholder / Not Applicable
  { id: 'placeholder_na', documentType: 'Not Applicable / Not Available', categoryGroup: 'Placeholder / Not Applicable', description: 'Placeholder page stating document is NA, Nil, or Not Available.' },

  // Other Document
  { id: 'other_document', documentType: 'Other Document', categoryGroup: 'Other Document', description: 'Any other RERA filing document that does not fit the types above.' },
];

const RERA_TYPE_BY_ID = new Map(RERA_DOCUMENT_TYPES.map((entry) => [entry.id, entry]));

export const RERA_CATEGORY_CRITERIA = Object.fromEntries(
  RERA_DOCUMENT_TYPES.map((entry) => [entry.id, `${entry.documentType} (${entry.categoryGroup}): ${entry.description}`]),
);

const DEPRECATED_RERA_TYPE_ALIASES = new Map([
  ['site_development_plan', 'master_plan'],
  ['sanctioned_building_plan', 'floor_plan'],
]);

/** Resolves a RERA document type ID (from RERA_DOCUMENT_TYPES) to its plain-English labels. */
export function resolveReraTypeById(id) {
  const canonicalId = DEPRECATED_RERA_TYPE_ALIASES.get(id) ?? id;
  return RERA_TYPE_BY_ID.get(canonicalId) ?? {
    id: 'other_document',
    documentType: 'Other Document',
    categoryGroup: 'Other Document',
  };
}

/**
 * Classifies an ambiguous RERA document into a plain-English RERA document type and group
 * using Gemini Decisions ChoiceQuestion over filename metadata, text excerpt, and page-1 image.
 */
export async function classifyReraDocument(
  client,
  { projectName = '', documentLabel = '', contentType = '', textExcerpt = '', image = null } = {},
) {
  const lines = [
    `Project: ${projectName || 'Unknown'}`,
    `Document filename/label: ${documentLabel || 'Unknown'}`,
    `Content-Type: ${contentType || 'unknown'}`,
  ];
  if (textExcerpt) {
    lines.push(`Page 1 extracted text excerpt: ${textExcerpt}`);
  }
  const input = [{ type: 'text', text: `${lines.join('\n')}\n` }];
  if (image?.data && image?.mimeType) {
    input.push({
      type: 'image',
      data: image.data,
      mime_type: image.mimeType,
      resolution: 'medium',
    });
  }

  const result = await client.decisions.create({
    model: MODEL,
    input,
    questions: {
      rera_category: {
        type: 'choice',
        instructions:
          'Inspect the actual visual page 1 content and extracted text excerpt of this Indian real-estate RERA document first (filenames can be mislabeled, numbered only as Annexures, or misleading). For architectural plan drawings, strictly distinguish: master_plan (shows the whole project site/layout area with multiple towers/blocks inside), floor_plan (a horizontal slice of a single tower floor showing multiple flats, corridors, stairs, and lifts), and individual_floor_plan (one standalone residential unit/flat layout such as a 2 BHK or 3 BHK). Classify what the document actually is into the single most accurate plain-English RERA document type.',
        criteria: RERA_CATEGORY_CRITERIA,
      },
    },
  });

  const answer = result.answers?.rera_category;
  if (answer?.type !== 'choice' || typeof answer.choice !== 'string') {
    throw new Error('Decisions API returned an invalid RERA category choice');
  }

  const resolved = resolveReraTypeById(answer.choice);
  return {
    typeId: resolved.id,
    documentType: resolved.documentType,
    categoryGroup: resolved.categoryGroup,
    category: resolved.documentType,
    confidence: answer.confidence ?? 0,
    probabilities: answer.probabilities ?? {},
    usage: result.usage,
  };
}
