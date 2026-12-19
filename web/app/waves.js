// The moving background: near white with four layers of soft waves.
export const WAVE_VERTEX = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
export const WAVE_FRAGMENT = `
      uniform float uTime, uScroll, uAspect; uniform vec2 uMouse; varying vec2 vUv;
      vec3 rgb(float r, float g, float b){ return vec3(r, g, b) / 255.0; }
      vec3 toLinear(vec3 c){ return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
      void main(){
        float sy = 1.0 - vUv.y;              // 0 at the top of the screen
        float page = sy + uScroll;           // position on the page, in screens
        vec3 end = rgb(244.0, 244.0, 245.0);  // #f4f4f5, the page colour
        vec3 col = rgb(252.0, 252.0, 253.0);
        col = mix(col, rgb(244.0, 245.0, 248.0), smoothstep(0.0, 0.49, page));
        col = mix(col, rgb(232.0, 236.0, 244.0), smoothstep(0.49, 1.0, page));
        col = mix(col, end, smoothstep(1.0, 1.56, page));

        // blue glow behind the ring
        vec2 g = vec2((vUv.x - 0.73) * uAspect, page - 0.46);
        col -= rgb(18.0, 14.0, 4.0) * exp(-dot(g, g) * 7.0) * 0.7;

        // four layers of waves; a nearer layer moves faster (parallax)
        for (int n = 0; n < 4; n++) {
          float k = float(n), depth = 0.12 + 0.16 * k;
          float x = vUv.x * uAspect + uMouse.x * depth * 0.09;
          float y = sy + uScroll * depth + uMouse.y * depth * 0.06;
          float yy = fract(y / 1.15 - k * 0.27 - 0.12) * 1.15 - 0.575;
          float t = uTime * (0.16 + 0.05 * k);
          float w = 0.10 * sin(x * (1.7 + 0.4 * k) + t + k * 1.9)
                  + 0.05 * sin(x * (3.6 + 0.5 * k) - t * 1.4 + k * 4.1) - x * 0.06 + 0.06;
          float d = yy - w;
          float fade = smoothstep(0.575, 0.3, abs(yy));
          float sheet = smoothstep(0.0, 0.004, d) * exp(-d * 8.0);     // the silhouette under the crest
          float crest = exp(-abs(d) * 160.0);                          // the lit edge
          col = mix(col, rgb(206.0, 214.0, 232.0), sheet * fade * (0.20 + 0.06 * k));
          col += rgb(255.0, 255.0, 255.0) * crest * fade * (0.035 + 0.01 * k);
        }
        col = vec3(dot(col, vec3(0.299, 0.587, 0.114)));   // black and white
        gl_FragColor = vec4(toLinear(col), 1.0);
        #include <colorspace_fragment>
      }`;
