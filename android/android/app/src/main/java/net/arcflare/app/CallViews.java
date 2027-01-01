package net.arcflare.app;

import android.animation.ValueAnimator;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

/** What the screen of a real call is made of (CallActivity): its colours, round buttons with our own icons, and the face that moves with the voice. */
final class CallViews {

    static final int BACK = Color.rgb(11, 11, 10), INK = Color.rgb(237, 234, 226), SOFT = Color.rgb(168, 165, 155), AMBER = Color.rgb(255, 176, 32);
    static final int PLAIN = Color.rgb(42, 42, 39), RED = Color.rgb(200, 48, 32), GREEN = Color.rgb(11, 138, 126);

    private CallViews() { }

    static int dp(Context c, float n) { return Math.round(n * c.getResources().getDisplayMetrics().density); }

    /** A round button with its name below. The name is what a screen reader says. */
    static final class Round extends LinearLayout {
        private final ImageView disc;
        private final TextView name;
        private final int color;

        Round(Context c, int size, int color, char icon, String label) {
            super(c);
            this.color = color;
            setOrientation(VERTICAL);
            setGravity(Gravity.CENTER_HORIZONTAL);
            disc = new ImageView(c);
            disc.setScaleType(ImageView.ScaleType.FIT_CENTER);
            int p = dp(c, size * 0.27f);
            disc.setPadding(p, p, p, p);
            disc.setDuplicateParentStateEnabled(true);
            addView(disc, new LayoutParams(dp(c, size), dp(c, size)));
            name = new TextView(c);
            name.setTextSize(13);
            name.setTextColor(SOFT);
            name.setGravity(Gravity.CENTER);
            name.setPadding(0, dp(c, 8), 0, 0);
            addView(name);
            setClickable(true);
            setFocusable(true);
            set(icon, label, false);
        }

        /** lit: this is switched on. */
        void set(char icon, String label, boolean lit) {
            GradientDrawable g = new GradientDrawable();
            g.setShape(GradientDrawable.OVAL);
            g.setColor(lit ? INK : color);
            disc.setBackground(new RippleDrawable(ColorStateList.valueOf(Color.argb(90, 255, 255, 255)), g, null));
            disc.setImageDrawable(new Icon(icon, lit ? BACK : Color.WHITE));
            name.setText(label);
            setContentDescription(lit ? label + ", on" : label);
        }

        @Override
        public CharSequence getAccessibilityClassName() { return Button.class.getName(); }
    }

    /** Our own line icons, on a grid of 24: m microphone, x microphone off, s speaker, v camera, f other camera, a answer, h hang up. */
    static final class Icon extends Drawable {
        private final char kind;
        private final Paint line = new Paint(Paint.ANTI_ALIAS_FLAG);

        Icon(char kind, int color) {
            this.kind = kind;
            line.setColor(color);
            line.setStrokeCap(Paint.Cap.ROUND);
            line.setStrokeJoin(Paint.Join.ROUND);
        }

        @Override
        public void draw(Canvas c) {
            c.save();
            c.translate(getBounds().left, getBounds().top);
            c.scale(getBounds().width() / 24f, getBounds().height() / 24f);
            line.setStyle(Paint.Style.STROKE);
            line.setStrokeWidth(2);
            switch (kind) {
                case 'm': case 'x':
                    c.drawRoundRect(9, 2.5f, 15, 14, 3, 3, line);
                    c.drawArc(5.5f, 5, 18.5f, 18, 0, 180, false, line);
                    c.drawLine(12, 18, 12, 21.5f, line);
                    if (kind == 'x') c.drawLine(3.5f, 3, 20.5f, 21, line);
                    break;
                case 's':
                    Path p = new Path();
                    p.moveTo(3, 9.5f); p.lineTo(7, 9.5f); p.lineTo(12, 5); p.lineTo(12, 19); p.lineTo(7, 14.5f); p.lineTo(3, 14.5f); p.close();
                    c.drawPath(p, line);
                    c.drawArc(11, 8.5f, 17, 15.5f, -50, 100, false, line);
                    c.drawArc(9, 5, 21, 19, -50, 100, false, line);
                    break;
                case 'v':
                    c.drawRoundRect(2.5f, 6.5f, 15.5f, 17.5f, 2.5f, 2.5f, line);
                    Path v = new Path();
                    v.moveTo(15.5f, 11); v.lineTo(21.5f, 7.5f); v.lineTo(21.5f, 16.5f); v.lineTo(15.5f, 13);
                    c.drawPath(v, line);
                    break;
                case 'f':
                    c.drawArc(4, 4, 20, 20, 190, 130, false, line);
                    c.drawArc(4, 4, 20, 20, 10, 130, false, line);
                    Path f = new Path();
                    f.moveTo(18.6f, 2.8f); f.lineTo(18.4f, 7.2f); f.lineTo(14, 7);
                    f.moveTo(5.4f, 21.2f); f.lineTo(5.6f, 16.8f); f.lineTo(10, 17);
                    c.drawPath(f, line);
                    break;
                default: // a handset: lying down to hang up, turned up to answer
                    if (kind == 'a') c.rotate(-135, 12, 12);
                    line.setStrokeWidth(4);
                    c.drawArc(2.5f, 9, 21.5f, 27, 205, 130, false, line);
                    line.setStrokeWidth(5);
                    c.drawLine(4, 13.6f, 4.3f, 15, line);
                    c.drawLine(20, 13.6f, 19.7f, 15, line);
            }
            c.restore();
        }

        @Override
        public void setAlpha(int a) { line.setAlpha(a); }

        @Override
        public void setColorFilter(ColorFilter f) { line.setColorFilter(f); }

        @Override
        public int getOpacity() { return PixelFormat.TRANSLUCENT; }
    }

    /** Who calls, in rings that spread while it rings and swell with the voice. Still when the phone's animations are off. */
    static final class Face extends View {
        private final Drawable picture;
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final LiveCall call;
        private float level;

        Face(Context c, LiveCall call, Drawable picture) {
            super(c);
            this.call = call;
            this.picture = picture;
            setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
        }

        @Override
        protected void onDraw(Canvas c) {
            float x = getWidth() / 2f, y = getHeight() / 2f, most = Math.min(x, y), r = Math.min(most * 0.5f, dp(getContext(), 76));
            boolean moves = ValueAnimator.areAnimatorsEnabled() && call.state != LiveCall.ENDED;
            paint.setColor(AMBER);
            if (call.state == LiveCall.RINGING || call.state == LiveCall.TALKING && call.dialing) {
                for (int i = 0; i < 3; i++) {
                    float t = moves ? (SystemClock.uptimeMillis() % 2400 / 2400f + i / 3f) % 1 : (i + 1) / 4f;
                    paint.setAlpha(Math.round(70 * (1 - t)));
                    c.drawCircle(x, y, r + (most - r) * t, paint);
                }
            } else {
                level += ((moves ? call.loud() : 0) - level) * 0.3f;
                for (int i = 2; i > 0; i--) {
                    paint.setAlpha(call.state == LiveCall.ENDED ? 14 : 26);
                    c.drawCircle(x, y, r + (most - r) * i / 2 * (0.25f + 0.75f * level), paint);
                }
            }
            paint.setColor(call.state == LiveCall.ENDED ? SOFT : AMBER);
            c.drawCircle(x, y, r, paint);
            int half = Math.round(r * 1.45f); // the icon has a wide empty edge
            picture.setBounds(Math.round(x) - half, Math.round(y) - half, Math.round(x) + half, Math.round(y) + half);
            picture.draw(c);
            if (moves) postInvalidateOnAnimation();
        }
    }
}
