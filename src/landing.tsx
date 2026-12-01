import type { Context } from 'hono'
import { raw } from 'hono/html'
import { onboardingChannels } from './onboarding.js'

const styles = `
  body { margin: 0; font: 1rem/1.55 system-ui, sans-serif; }
  main { max-inline-size: 38rem; margin-inline: auto; padding: clamp(1.25rem, 6vw, 4rem) 1.25rem; }
  h1, h2 { line-height: 1.2; }
  section { margin-block-start: 2rem; }
  button { font: inherit; padding: .5rem .75rem; min-block-size: 44px; }
  fieldset { padding: 0; border: 0; margin: 0 0 1rem; min-inline-size: 0; }
  fieldset label, #chat-link { display: flex; align-items: center; gap: .5rem; min-block-size: 44px; }
  input:not([type=radio]) { box-sizing: border-box; display: block; font: inherit; max-inline-size: 100%; padding: .5rem; }
  #chat-link { inline-size: fit-content; }
  [hidden] { display: none !important; }
`

const script = `
  (() => {
    const status = document.getElementById('status');
    const signIn = document.getElementById('sign-in');
    const signOut = document.getElementById('sign-out');
    const checkout = document.getElementById('checkout');
    const refresh = document.getElementById('refresh-status');
    const channels = document.getElementById('channels');
    const setup = document.getElementById('chat-setup');
    const channelPicker = setup.querySelector('fieldset');
    const phoneFields = document.getElementById('phone-fields');
    const phone = document.getElementById('phone');
    const connect = document.getElementById('connect-chat');
    const setupStatus = document.getElementById('setup-status');
    const chatLink = document.getElementById('chat-link');
    const codeFields = document.getElementById('code-fields');
    const code = document.getElementById('chat-code');
    const copyCode = document.getElementById('copy-code');
    const checkConnection = document.getElementById('check-connection');
    const home = location.origin + '/';
    const returning = new URLSearchParams(location.search).get('checkout') === 'submitted';
    let clerk;
    let linkedChannels = [];
    let paymentChecks = 0;
    const selectedChannel = () => setup.querySelector('input[name="channel"]:checked')?.value;

    async function billingRequest(path, method, data) {
      const token = await clerk.session?.getToken();
      if (!token) throw new Error('No session token');
      const headers = { Authorization: 'Bearer ' + token };
      if (data) headers['Content-Type'] = 'application/json';
      return fetch(path, { method, headers, body: data ? JSON.stringify(data) : undefined });
    }

    function updateChatForm() {
      const channel = selectedChannel();
      const linked = linkedChannels.includes(channel);
      phoneFields.hidden = channel !== 'linq' || linked;
      phone.required = !phoneFields.hidden;
      connect.textContent = linked ? (channel === 'linq' ? 'Open iMessage' : 'Open Telegram')
        : channel === 'linq' && setup.dataset.sendFirst === 'true' ? 'Send me a welcome message' : 'Continue';
      connect.disabled = !channel;
      chatLink.hidden = true;
      codeFields.hidden = true;
      checkConnection.hidden = true;
      code.value = '';
      document.getElementById('copy-status').textContent = '';
      setupStatus.textContent = linked ? 'This channel is connected.' : '';
    }

    function showPro() {
      checkout.hidden = true;
      refresh.hidden = true;
      channels.hidden = false;
      status.textContent = 'Pro is active.';
      updateChatForm();
    }

    async function checkSubscription() {
      checkout.hidden = true;
      refresh.hidden = true;
      status.textContent = 'Checking your subscription…';
      try {
        const response = await billingRequest('/billing/status', 'GET');
        if (!response.ok) throw new Error('Billing status unavailable');
        const billing = await response.json();
        if (billing.hasPro) {
          linkedChannels = billing.linkedChannels || [];
          showPro();
        } else if (returning) {
          status.textContent = 'Waiting for payment confirmation…';
          if (++paymentChecks < 8) setTimeout(checkSubscription, 2000);
          else {
            status.textContent = 'Your payment is still being confirmed. Check again shortly.';
            refresh.hidden = false;
          }
        } else if (checkout.dataset.channelsReady === 'true') {
          status.textContent = '';
          checkout.hidden = false;
        } else {
          status.textContent = 'Chat setup is temporarily unavailable. Try again later.';
        }
      } catch {
        status.textContent = 'Unable to check your subscription. Try again.';
        refresh.hidden = false;
      }
    }

    async function start() {
      clerk = window.Clerk;
      await clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
      if (clerk.session) {
        signOut.hidden = false;
        await checkSubscription();
      } else {
        status.textContent = '';
        signIn.hidden = false;
      }
    }

    signIn.addEventListener('click', async () => {
      try {
        await clerk.redirectToSignIn({ redirectUrl: returning ? home + '?checkout=submitted' : home });
      } catch {
        status.textContent = 'Unable to open sign-in. Try again.';
      }
    });
    signOut.addEventListener('click', async () => {
      try {
        await clerk.signOut({ redirectUrl: home });
      } catch {
        status.textContent = 'Unable to sign out. Try again.';
      }
    });
    refresh.addEventListener('click', checkSubscription);
    setup.addEventListener('change', event => {
      if (event.target.name === 'channel') updateChatForm();
    });
    setup.addEventListener('submit', async event => {
      event.preventDefault();
      const channel = selectedChannel();
      if (linkedChannels.includes(channel)) {
        location.assign(setup.dataset[channel + 'Url']);
        return;
      }
      connect.disabled = true;
      channelPicker.disabled = true;
      setupStatus.textContent = 'Preparing your chat…';
      try {
        const response = await billingRequest('/billing/onboarding', 'POST',
          channel === 'linq' ? { channel, phone: phone.value } : { channel });
        if (!response.ok) {
          setupStatus.textContent = response.status === 400 ? 'Enter your number with its country code, starting with +.'
            : response.status === 409 ? 'You already have a pending setup code. Reuse it or try again in 15 minutes.'
            : 'Unable to prepare your chat. Try again.';
          return;
        }
        const result = await response.json();
        if (result.linked) {
          linkedChannels.push(channel);
          updateChatForm();
          return;
        }
        const opening = channel === 'telegram' ? 'Open Telegram' : 'Open iMessage';
        chatLink.href = result.url;
        chatLink.textContent = opening;
        chatLink.hidden = result.sent === true;
        checkConnection.hidden = false;
        if (channel === 'telegram') {
          setupStatus.textContent = 'Open Telegram and tap Start. The bot will connect your account and say hello.';
          chatLink.focus();
        } else {
          code.value = result.command;
          codeFields.hidden = false;
          setupStatus.textContent = result.sent
            ? 'Look for our welcome in Messages and reply with this code from the number you entered.'
            : 'Copy this code, open iMessage, and send it from the number you entered. Your assistant will reply when connected.';
          copyCode.focus();
        }
      } catch {
        setupStatus.textContent = 'Unable to prepare your chat. Try again.';
      } finally {
        channelPicker.disabled = false;
        connect.disabled = false;
      }
    });
    copyCode.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(code.value);
        document.getElementById('copy-status').textContent = 'Code copied.';
      } catch {
        code.select();
        document.getElementById('copy-status').textContent = 'Copy the selected code.';
      }
    });
    checkConnection.addEventListener('click', async () => {
      const channel = selectedChannel();
      checkConnection.disabled = true;
      try {
        const response = await billingRequest('/billing/status', 'GET');
        if (!response.ok) throw new Error('Connection status unavailable');
        const billing = await response.json();
        if (selectedChannel() !== channel) return;
        if (billing.linkedChannels?.includes(channel)) {
          linkedChannels = billing.linkedChannels;
          updateChatForm();
          connect.focus();
        } else {
          setupStatus.textContent = 'Waiting for your message. Finish the steps in chat, then check again.';
        }
      } catch {
        setupStatus.textContent = 'Unable to check the connection. Try again.';
      } finally {
        checkConnection.disabled = false;
      }
    });
    checkout.addEventListener('click', async () => {
      checkout.disabled = true;
      status.textContent = 'Opening checkout…';
      try {
        const response = await billingRequest('/billing/checkout', 'POST');
        if (response.status === 409) {
          await checkSubscription();
        } else {
          if (!response.ok) throw new Error('Checkout unavailable');
          const { checkoutUrl } = await response.json();
          location.assign(checkoutUrl);
        }
      } catch {
        status.textContent = 'Unable to open checkout. Try again.';
      } finally {
        checkout.disabled = false;
      }
    });
    start().catch(() => { status.textContent = 'Unable to load sign-in. Refresh the page to try again.'; });
  })();
`

export function renderLanding(c: Context) {
  c.header('Cache-Control', 'no-store')
  const { CLERK_ISSUER_URL, CLERK_PUBLISHABLE_KEY, PADDLE_API_KEY, PADDLE_PRICE_ID,
    PADDLE_NOTIFICATION_WEBHOOK_SECRET, PADDLE_CLIENT_TOKEN, PADDLE_CHECKOUT_ORIGIN } = process.env
  const billingReady = Boolean(PADDLE_API_KEY && PADDLE_PRICE_ID && PADDLE_NOTIFICATION_WEBHOOK_SECRET &&
    PADDLE_CLIENT_TOKEN && PADDLE_CHECKOUT_ORIGIN)
  const issuer = URL.parse(CLERK_ISSUER_URL ?? '')
  const clerkReady = issuer?.protocol === 'https:' && issuer.origin === CLERK_ISSUER_URL &&
    /^pk_(test|live)_[a-zA-Z0-9+/=$-]+$/.test(CLERK_PUBLISHABLE_KEY ?? '')
  const { telegram: telegramUrl, linq: imessageUrl, sendFirst } = onboardingChannels()

  return c.html(<>{raw('<!doctype html>')}
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Personal Assistant</title>
        <style>{raw(styles)}</style>
      </head>
      <body>
        <main>
          <h1>Your personal assistant in your messages</h1>
          <p>Ask questions, look things up, and get help with files over iMessage or Telegram.</p>
          <section aria-labelledby="pro-heading">
            <h2 id="pro-heading">Personal Assistant Pro</h2>
            <p>$20 USD per month</p>
            <p id="status" role="status">{!billingReady ? 'Subscriptions aren’t available yet.' :
              clerkReady ? 'Loading sign-in…' : 'Sign-in is temporarily unavailable.'}</p>
            <button id="sign-in" type="button" hidden>Sign in to get started</button>
            <button id="checkout" type="button" data-channels-ready={String(Boolean(telegramUrl || imessageUrl))} hidden>
              Subscribe to Pro
            </button>
            <button id="refresh-status" type="button" hidden>Check subscription</button>
            <noscript><p>Enable JavaScript to sign in and subscribe.</p></noscript>
          </section>
          <section id="channels" aria-labelledby="channels-heading" hidden>
            <h2 id="channels-heading">Start chatting</h2>
            <form id="chat-setup" data-telegram-url={telegramUrl} data-linq-url={imessageUrl}
              data-send-first={String(sendFirst)} hidden={!telegramUrl && !imessageUrl}>
              <fieldset>
                <legend>Choose a chat app</legend>
                {telegramUrl && <label><input type="radio" name="channel" value="telegram" required /> Telegram</label>}
                {imessageUrl && <label><input type="radio" name="channel" value="linq" required /> iMessage</label>}
              </fieldset>
              <div id="phone-fields" hidden>
                <label for="phone">Your iMessage phone number</label>
                <input id="phone" type="tel" autocomplete="tel" maxlength={40} placeholder="+92 300 1234567"
                  aria-describedby="phone-help" />
                <p id="phone-help">{sendFirst
                  ? 'Include your country code. We’ll send one welcome message to this number.'
                  : 'Include your country code. Send the setup code from this number in Messages.'}</p>
              </div>
              <button type="submit" id="connect-chat" disabled>Continue</button>
            </form>
            {!telegramUrl && !imessageUrl && <p>Chat setup is temporarily unavailable.</p>}
            <p id="setup-status" role="status"></p>
            <div id="code-fields" hidden>
              <label for="chat-code">Setup code</label>
              <input id="chat-code" readonly size={45} />
              <button type="button" id="copy-code">Copy setup code</button>
              <p id="copy-status" role="status"></p>
            </div>
            <a id="chat-link" hidden>Open chat</a>
            <button type="button" id="check-connection" hidden>Check connection</button>
          </section>
          <section><button id="sign-out" type="button" hidden>Sign out</button></section>
        </main>
        {billingReady && clerkReady && <>
          <script crossorigin="anonymous" src={`${issuer.origin}/npm/@clerk/ui@1/dist/ui.browser.js`}></script>
          <script crossorigin="anonymous" src={`${issuer.origin}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`}
            data-clerk-publishable-key={CLERK_PUBLISHABLE_KEY}></script>
          <script>{raw(script)}</script>
        </>}
      </body>
    </html>
  </>)
}
