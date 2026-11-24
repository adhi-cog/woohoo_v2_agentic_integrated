package com.sb.woohoo.di;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

/**
 * The notifier is the one thing standing between a dead session and a room display that shows a
 * Wi-Fi error forever. Its two jobs are both about timing:
 *
 *   - a session almost always dies while the app is idle and nothing is listening, so the news
 *     has to be kept and replayed to whoever attaches next, however much later;
 *   - once it is known, the network layer must stop asking, or a dead session doubles the app's
 *     request volume for as long as it stays dead.
 *
 * State is static, so each test clears it first - that is also why reset() is exercised here
 * rather than assumed.
 */
public class SessionExpiryNotifierTest {

    private final List<String> heard = new ArrayList<>();
    private final SessionExpiryNotifier.Listener recorder = heard::add;

    @Before
    @After
    public void clearStaticState() {
        SessionExpiryNotifier.clearListener(recorder);
        SessionExpiryNotifier.setListener(null);
        SessionExpiryNotifier.reset();
        heard.clear();
    }

    @Test
    public void startsOutUnexpired() {
        assertFalse(SessionExpiryNotifier.isExpired());
        assertNull(SessionExpiryNotifier.expiryReason());
    }

    @Test
    public void tellsAnAttachedListener() {
        SessionExpiryNotifier.setListener(recorder);
        SessionExpiryNotifier.notifyExpired("Refresh Token is invalid");

        assertEquals(1, heard.size());
        assertEquals("Refresh Token is invalid", heard.get(0));
        assertTrue(SessionExpiryNotifier.isExpired());
    }

    /**
     * The case that matters most. The session dies overnight with no Activity attached; the
     * listener that registers in the morning still has to be told, or the app comes up believing
     * it is signed in and the only symptom is a sync error.
     */
    @Test
    public void replaysAnExpiryThatHappenedWhileNothingWasListening() {
        SessionExpiryNotifier.notifyExpired("Refresh Token is invalid");
        assertTrue("expiry should be remembered with no listener attached",
                SessionExpiryNotifier.isExpired());

        SessionExpiryNotifier.setListener(recorder);

        assertEquals(1, heard.size());
        assertEquals("Refresh Token is invalid", heard.get(0));
    }

    /**
     * A dying session fails several in-flight calls at once, each of which reports it. The user
     * should be sent to sign in once, not have the screen reset under them repeatedly.
     */
    @Test
    public void announcesAnExpiryOnlyOnce() {
        SessionExpiryNotifier.setListener(recorder);
        SessionExpiryNotifier.notifyExpired("first");
        SessionExpiryNotifier.notifyExpired("second");
        SessionExpiryNotifier.notifyExpired("third");

        assertEquals(1, heard.size());
        assertEquals("the first reason is the one that explains it", "first", heard.get(0));
        assertEquals("first", SessionExpiryNotifier.expiryReason());
    }

    /** A sign-in clears the latch, so the network layer is free to refresh again. */
    @Test
    public void aResetLiftsTheLatch() {
        SessionExpiryNotifier.notifyExpired("Refresh Token is invalid");
        assertTrue(SessionExpiryNotifier.isExpired());

        SessionExpiryNotifier.reset();

        assertFalse(SessionExpiryNotifier.isExpired());
        assertNull(SessionExpiryNotifier.expiryReason());
    }

    /** And after a reset the next expiry is genuinely new news, not swallowed by the old latch. */
    @Test
    public void reportsAFreshExpiryAfterAReset() {
        SessionExpiryNotifier.setListener(recorder);
        SessionExpiryNotifier.notifyExpired("first");
        SessionExpiryNotifier.reset();
        SessionExpiryNotifier.notifyExpired("second");

        assertEquals(2, heard.size());
        assertEquals("second", heard.get(1));
    }

    /** A listener that has been detached hears nothing more. */
    @Test
    public void saysNothingToADetachedListener() {
        SessionExpiryNotifier.setListener(recorder);
        SessionExpiryNotifier.clearListener(recorder);
        SessionExpiryNotifier.notifyExpired("Refresh Token is invalid");

        assertTrue(heard.isEmpty());
        assertTrue("the latch still holds, so the next listener is told",
                SessionExpiryNotifier.isExpired());
    }

    /**
     * An Activity being torn down must not unregister the one that replaced it. Android recreates
     * an Activity before destroying the old instance, so the stale onDestroy arrives last and
     * would otherwise leave nothing listening.
     */
    @Test
    public void aDepartingListenerCannotDetachItsReplacement() {
        List<String> replacementHeard = new ArrayList<>();
        SessionExpiryNotifier.Listener outgoing = heard::add;
        SessionExpiryNotifier.Listener incoming = replacementHeard::add;

        SessionExpiryNotifier.setListener(outgoing);
        SessionExpiryNotifier.setListener(incoming);
        SessionExpiryNotifier.clearListener(outgoing);

        SessionExpiryNotifier.notifyExpired("Refresh Token is invalid");

        assertTrue("the outgoing listener should hear nothing", heard.isEmpty());
        assertEquals("the replacement should still be attached", 1, replacementHeard.size());
    }

    /** Attaching a second listener replaces the first rather than fanning out to both. */
    @Test
    public void onlyTheCurrentListenerIsCalled() {
        List<String> replacementHeard = new ArrayList<>();
        SessionExpiryNotifier.setListener(heard::add);
        SessionExpiryNotifier.setListener(replacementHeard::add);
        SessionExpiryNotifier.notifyExpired("Refresh Token is invalid");

        assertTrue(heard.isEmpty());
        assertEquals(1, replacementHeard.size());
    }
}
