'use strict';

const API_ENDPOINT = '/api/submit-quote';
const navbar = document.getElementById('navbar');
const hamburger = document.getElementById('hamburger');
const navMenu = document.getElementById('nav-menu');
const modal = document.getElementById('booking-modal');
const modalService = document.getElementById('modal-service');
const modalMessage = document.getElementById('modal-message');
const modalDefaultService = modalService?.value || '';
let previousPrefill = '';
let selectedProjectNote = '';
const backToTop = document.getElementById('back-to-top');
let lastFocusedElement = null;

function trackEvent(eventName, eventData = {}) {
  window.dataLayer?.push({ event: eventName, ...eventData });
  window.dispatchEvent(new CustomEvent(`handyman:${eventName}`, { detail: eventData }));
  if (typeof gtag !== 'undefined') gtag('event', eventName, eventData);
  if (typeof fbq !== 'undefined') fbq('trackCustom', eventName, eventData);
}

function trackConversion(conversionType, conversionData = {}) {
  const cfg = window.SITE_TRACKING || {};
  const sendTo = cfg.googleAdsConversion;
  const isPlaceholder = !sendTo || /X{3,}|CONVERSION_LABEL/i.test(sendTo);
  const txnId = `txn_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

  if (typeof gtag !== 'undefined' && !isPlaceholder) {
    gtag('event', 'conversion', {
      send_to: sendTo,
      value: 1.0,
      currency: 'USD',
      transaction_id: txnId,
    });
  }
  if (typeof gtag !== 'undefined' && cfg.ga4Id && !/X{3,}/.test(cfg.ga4Id)) {
    gtag('event', 'generate_lead', {
      event_category: conversionType,
      service: conversionData.service || 'general',
    });
  }
  if (typeof fbq !== 'undefined') {
    fbq('track', 'Lead', {
      content_name: conversionType,
      content_category: conversionData.service || 'general',
    });
  }
  trackEvent('conversion', { conversion_type: conversionType, ...conversionData });
}

function setMenu(open) {
  navMenu.classList.toggle('active', open);
  hamburger.classList.toggle('active', open);
  hamburger.setAttribute('aria-expanded', String(open));
  hamburger.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
}

hamburger.addEventListener('click', () => setMenu(!navMenu.classList.contains('active')));
document.querySelectorAll('.nav-link').forEach(link => link.addEventListener('click', () => setMenu(false)));
document.addEventListener('click', event => {
  if (!navMenu.contains(event.target) && !hamburger.contains(event.target)) setMenu(false);
});

function openBookingModal(service = '', projectNote = '') {
  if (!modal) return;
  lastFocusedElement = document.activeElement;
  const chosenService = modalService && Array.from(modalService.options).some(option => option.value === service && service)
    ? service : modalDefaultService;
  if (modalService) modalService.value = chosenService;
  selectedProjectNote = projectNote;
  if (modalMessage && (!modalMessage.value || modalMessage.value === previousPrefill)) {
    previousPrefill = projectNote ? `Interested in: ${projectNote}.` : '';
    modalMessage.value = previousPrefill;
  } else {
    previousPrefill = '';
  }
  modal.classList.add('active');
  modal.setAttribute('aria-hidden', 'false');
  document.body.classList.add('modal-open');
  modal.querySelector('input, select, textarea, button')?.focus();
  trackEvent('estimate_modal_open', { service: chosenService || 'not_selected' });
}

function closeBookingModal() {
  modal.classList.remove('active');
  modal.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('modal-open');
  lastFocusedElement?.focus();
}

document.querySelectorAll('[data-open-modal]:not([data-service])').forEach(button => button.addEventListener('click', () => openBookingModal()));
modalService?.addEventListener('change', () => {
  if (modalMessage?.value === previousPrefill) modalMessage.value = '';
  previousPrefill = '';
  selectedProjectNote = '';
});
document.querySelectorAll('[data-close-modal]').forEach(button => button.addEventListener('click', closeBookingModal));
document.querySelectorAll('[data-service]').forEach(button => button.addEventListener('click', () => openBookingModal(button.dataset.service, button.dataset.projectNote)));

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && modal.classList.contains('active')) closeBookingModal();
  if (event.key === 'Tab' && modal.classList.contains('active')) {
    const focusable = [...modal.querySelectorAll('button, input, select, textarea, a[href]')].filter(element => !element.disabled);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
});

function normalizePhone(input) {
  let digits = input.value.replace(/\D/g, '');
  if (!digits.length) return;
  if (digits.length >= 11 && digits.startsWith('1')) digits = digits.slice(1);
  if (digits.length > 10) return; // Leave excess digits visible for validation instead of changing the number.
  if (digits.startsWith('1') && digits.length < 10) return; // Preserve an incrementally typed country code.
  if (digits.length > 6) input.value = `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  else if (digits.length > 3) input.value = `(${digits.slice(0, 3)}) ${digits.slice(3)}`;
  else if (digits.length) input.value = `(${digits}`;
}

document.querySelectorAll('input[type="tel"]').forEach(input => input.addEventListener('input', () => normalizePhone(input)));
document.querySelectorAll('input[name="zip"]').forEach(input => input.addEventListener('input', () => {
  input.value = input.value.replace(/[^\d-]/g, '').slice(0, 10);
}));

function setFormStatus(form, message, type) {
  const status = form.querySelector('.form-status');
  if (!status) return;
  status.textContent = message;
  status.className = `form-status visible ${type}`;
}

function clearFieldErrors(form) {
  form.querySelectorAll('[aria-invalid="true"]').forEach(field => field.removeAttribute('aria-invalid'));
}

function validateForm(form) {
  clearFieldErrors(form);
  const requiredFields = [...form.querySelectorAll('[required]')];
  let firstInvalid = null;
  for (const field of requiredFields) {
    if (!field.checkValidity()) {
      field.setAttribute('aria-invalid', 'true');
      firstInvalid ||= field;
    }
  }
  const phone = form.querySelector('[name="phone"]');
  if (phone && (!/^[+\d().\s-]+$/.test(phone.value)
      || !/^(?:1)?[2-9]\d{2}[2-9]\d{6}$/.test(phone.value.replace(/\D/g, '')))) {
    phone.setAttribute('aria-invalid', 'true');
    firstInvalid ||= phone;
  }
  if (firstInvalid) {
    firstInvalid.focus();
    setFormStatus(form, 'Please complete the highlighted fields before sending.', 'error');
    return false;
  }
  return true;
}

// Live recovery (QA finding 2026-12-18): after a blocked submit, the red
// highlights and the error banner used to stay until the next submit, so a
// corrected form still looked invalid. Now a field's highlight clears as
// soon as the field validates, and the banner clears when no highlighted
// fields remain. Highlighting is still added only on submit.
function fieldCurrentlyValid(form, field) {
  if (!field.checkValidity()) return false;
  if (field.name === 'phone') {
    return /^[+\d().\s-]+$/.test(field.value)
      && /^(?:1)?[2-9]\d{2}[2-9]\d{6}$/.test(field.value.replace(/\D/g, ''));
  }
  return true;
}

document.querySelectorAll('form').forEach(form => {
  const refreshField = event => {
    const field = event.target;
    if (!(field instanceof Element) || !field.hasAttribute('aria-invalid')) return;
    if (!fieldCurrentlyValid(form, field)) return;
    field.removeAttribute('aria-invalid');
    if (!form.querySelector('[aria-invalid="true"]')) {
      const status = form.querySelector('.form-status');
      if (status && status.classList.contains('error')) {
        status.textContent = '';
        status.className = 'form-status';
      }
    }
  };
  form.addEventListener('input', refreshField);
  form.addEventListener('change', refreshField);
});

async function submitToAPI(data) {
  const response = await fetch(API_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'accept': 'application/json' },
    body: JSON.stringify(data),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.message || 'We could not send your request. Please try again.');
  }
  if (payload.success !== true || payload.delivered !== true) throw new Error('The request was not confirmed. Please try again.');
  return payload;
}

async function handleFormSubmission(form, formType) {
  if (!validateForm(form)) return;
  const submitButton = form.querySelector('button[type="submit"]');
  // The button's content is the site's own static markup (label text
  // + icon) and is kept as DOM nodes, never as an HTML string: no
  // markup is parsed to swap or restore it, and nothing a visitor
  // types can reach this button's content.
  const originalContent = [...submitButton.childNodes].map(node => node.cloneNode(true));
  const data = Object.fromEntries(new FormData(form).entries());
  data.form_type = formType;
  if (formType === 'modal_form' && selectedProjectNote) {
    const note = `Interested in: ${selectedProjectNote}.`;
    if (!data.message?.includes(note)) data.message = `${note}\n${data.message || ''}`.trim();
  }

  submitButton.disabled = true;
  const spinner = document.createElement('i');
  spinner.className = 'handymen-icon handymen-icon--spin';
  const svgNS = 'http://www.w3.org/2000/svg';
  const spinnerSvg = document.createElementNS(svgNS, 'svg');
  spinnerSvg.setAttribute('class', 'handymen-icon-svg');
  spinnerSvg.setAttribute('viewBox', '0 0 24 24');
  spinnerSvg.setAttribute('focusable', 'false');
  const spinnerUse = document.createElementNS(svgNS, 'use');
  spinnerUse.setAttribute('href', '/images/handymen-icons-v1.svg#loader-circle');
  spinnerSvg.append(spinnerUse);
  spinner.append(spinnerSvg);
  spinner.setAttribute('aria-hidden', 'true');
  submitButton.replaceChildren(spinner, document.createTextNode(' Sending…'));
  setFormStatus(form, 'Sending your request securely…', '');
  trackEvent('form_submit_attempt', { form_type: formType, service: data.service });

  try {
    const result = await submitToAPI({ ...data, form_type: formType });
    form.reset();
    clearFieldErrors(form);
    setFormStatus(form, result.message || 'Your request was sent. We’ll review the details and follow up.', 'success');
    trackEvent('lead_submitted', { form_type: formType, service: data.service });
    trackConversion(formType, { service: data.service });
    // The API returns the Beckloop cabinet order number as the request
    // reference when the cabinet sync confirmed it (QA 2027-01-01); it
    // rides to the thank-you page as a query param. Without it the
    // thank-you page shows its honest fallback instead of a number.
    const reference = typeof result.reference === 'string' && /^[0-9]{1,10}$/.test(result.reference) ? result.reference : null;
    window.setTimeout(() => {
      if (reference) window.location.assign(`/thank-you.html?ref=${reference}`);
      else window.location.assign('/thank-you.html');
    }, 500);
    return;
  } catch (error) {
    setFormStatus(form, error.message, 'error');
    trackEvent('form_submit_error', { form_type: formType, service: data.service });
  } finally {
    submitButton.disabled = false;
    submitButton.replaceChildren(...originalContent.map(node => node.cloneNode(true)));
  }
}

[
  ['hero-form', 'hero_form'],
  ['contact-form', 'contact_form'],
  ['modal-form', 'modal_form'],
].forEach(([id, formType]) => {
  const form = document.getElementById(id);
  form?.addEventListener('submit', event => {
    event.preventDefault();
    handleFormSubmission(form, formType);
  });
  const button = form?.querySelector('[data-js-submit]');
  if (button) button.disabled = false;
});

const coverageForm = document.getElementById('zip-coverage-form');
if (coverageForm) {
  const input = coverageForm.querySelector('#coverage-zip');
  const button = coverageForm.querySelector('[data-js-submit]');
  const status = coverageForm.querySelector('.form-status');
  const showCoverage = (message, state) => {
    status.textContent = message;
    status.className = `form-status visible ${state}`;
  };
  input.addEventListener('input', () => {
    input.value = input.value.replace(/\D/g, '').slice(0, 5);
    input.removeAttribute('aria-invalid');
    status.textContent = '';
  });
  let checkingCoverage = false;
  coverageForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (checkingCoverage) return;
    const zip = input.value;
    if (!/^\d{5}$/.test(zip)) {
      input.setAttribute('aria-invalid', 'true');
      showCoverage('Enter a five-digit ZIP code.', 'error');
      input.focus();
      return;
    }
    input.removeAttribute('aria-invalid');
    checkingCoverage = true;
    button.disabled = true;
    showCoverage('Checking the service area…', '');
    try {
      const response = await fetch('/api/service-area', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'application/json' },
        body: JSON.stringify({ zip }),
        signal: AbortSignal.timeout(8000),
      });
      const { covered } = await response.json();
      if (!response.ok || typeof covered !== 'boolean') throw new Error('Coverage not confirmed');
      if (input.value === zip) {
        showCoverage(covered
          ? 'This ZIP is listed in our service area. This does not confirm appointment availability.'
          : 'This ZIP is not listed in our service area.', covered ? 'success' : '');
      }
    } catch {
      if (input.value === zip) showCoverage('We could not check this ZIP. Please try again.', 'error');
    } finally {
      checkingCoverage = false;
      button.disabled = false;
    }
  });
  button.disabled = false;
}

document.querySelectorAll('a[href^="tel:"]').forEach(link => {
  link.addEventListener('click', () => {
    trackEvent('phone_click', { phone_number: link.getAttribute('href')?.replace('tel:', '') || '' });
  });
});

document.querySelectorAll('a[href*="agent.retellai.com/orb/"]').forEach(link => {
  link.addEventListener('click', () => {
    trackEvent('browser_call_start', { channel: 'retell_browser_call' });
  });
});

window.addEventListener('scroll', () => {
  navbar.classList.toggle('scrolled', window.scrollY > 20);
  backToTop.classList.toggle('visible', window.scrollY > 700);
}, { passive: true });

backToTop.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
document.getElementById('current-year').textContent = new Date().getFullYear();

window.openBookingModal = openBookingModal;
window.closeBookingModal = closeBookingModal;
