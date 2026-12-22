// Scene-wide lighting built into three's shader chunks, so every built-in
// material picks it up without its own patch:
//  - cascaded sun shadows: three maps of growing size along the view, each
//    fragment uses the finest one that covers it
//  - aerial haze: exponential fog that thins out with altitude and glows
//    towards the sun
// Importing this module installs the chunks; that has to happen before the
// first material compiles.
import * as THREE from 'three';

// ---------------------------------------------------------------------------
// shader chunks
// ---------------------------------------------------------------------------

// Shared by reference across all materials: UniformsUtils.clone() copies
// three's math types but passes plain objects through.
export const aerialUniforms = {
  aerialSun: { value: { x: 0, y: 0, z: 0, w: 0 } }, // extra haze color towards the sun
  aerialDir: { value: { x: 0, y: 1, z: 0, w: 1 / 700 } }, // direction to the sun, 1 / scale height
};

const DIR_LIGHTS = /#if \( NUM_DIR_LIGHTS > 0 \) && defined\( RE_Direct \)[\s\S]*?#pragma unroll_loop_end\s*#endif/;

// The scene has one sun. Its cascades are separate directional lights that
// only contribute shadow maps; light 0 carries color and direction.
const CASCADED_SUN = /* glsl */ `
#if ( NUM_DIR_LIGHTS > 0 ) && defined( RE_Direct )
	DirectionalLight directionalLight = directionalLights[ 0 ];
	getDirectionalLightInfo( directionalLight, directLight );
	#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
	if ( receiveShadow ) {
		DirectionalLightShadow directionalLightShadow;
		float csmLit = 1.0;
		float csmOpen = 1.0; // share not yet covered by a finer cascade
		vec2 csmEdge;
		float csmIn;
		#pragma unroll_loop_start
		for ( int i = 0; i < NUM_DIR_LIGHT_SHADOWS; i ++ ) {
			csmEdge = abs( vDirectionalShadowCoord[ i ].xy * 2.0 - 1.0 );
			csmIn = csmOpen * ( 1.0 - smoothstep( 0.88, 0.98, max( csmEdge.x, csmEdge.y ) ) ) * step( vDirectionalShadowCoord[ i ].z, 1.0 );
			if ( csmIn > 0.002 ) {
				directionalLightShadow = directionalLightShadows[ i ];
				csmLit -= csmIn * ( 1.0 - getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) );
				csmOpen -= csmIn;
			}
		}
		#pragma unroll_loop_end
		directLight.color *= csmLit;
	}
	#endif
	RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
#endif`;

if (!DIR_LIGHTS.test(THREE.ShaderChunk.lights_fragment_begin)) {
  throw new Error('lights_fragment_begin has changed — adapt src/lighting.js to this three.js version');
}
THREE.ShaderChunk.lights_fragment_begin = THREE.ShaderChunk.lights_fragment_begin.replace(DIR_LIGHTS, CASCADED_SUN);

THREE.ShaderChunk.fog_pars_vertex = /* glsl */ `
#ifdef USE_FOG
	varying vec3 vFogRel;
#endif`;
THREE.ShaderChunk.fog_vertex = /* glsl */ `
#ifdef USE_FOG
	vFogRel = ( vec4( mvPosition.xyz, 0.0 ) * viewMatrix ).xyz; // camera → vertex in world axes
#endif`;
THREE.ShaderChunk.fog_pars_fragment = /* glsl */ `
#ifdef USE_FOG
	uniform vec3 fogColor;
	uniform float fogDensity;
	uniform vec4 aerialSun;
	uniform vec4 aerialDir;
	varying vec3 vFogRel;
	vec4 aerialHaze( vec3 rel ) {
		float dist = length( rel );
		// optical depth of a layer that thins exponentially with altitude
		float k = clamp( rel.y * aerialDir.w, -20.0, 20.0 );
		float path = abs( k ) > 0.001 ? ( 1.0 - exp( - k ) ) / k : 1.0 - 0.5 * k;
		float depth = fogDensity * dist * exp( - max( cameraPosition.y, 0.0 ) * aerialDir.w ) * path;
		float toSun = max( dot( rel, aerialDir.xyz ) / max( dist, 0.001 ), 0.0 );
		return vec4( fogColor + aerialSun.rgb * pow( toSun, 5.0 ), 1.0 - exp( - depth ) );
	}
#endif`;
THREE.ShaderChunk.fog_fragment = /* glsl */ `
#ifdef USE_FOG
	vec4 haze = aerialHaze( vFogRel );
	gl_FragColor.rgb = mix( gl_FragColor.rgb, haze.rgb, haze.a );
#endif`;
for (const lib of Object.values(THREE.ShaderLib)) {
  if (lib.uniforms.fogColor) Object.assign(lib.uniforms, aerialUniforms);
}

// ---------------------------------------------------------------------------
// cascades
// ---------------------------------------------------------------------------
const SPLITS = { 3: [0.045, 0.2, 1], 2: [0.12, 1] };
// the wide cascades hardly change from frame to frame: redraw them less often
const CADENCE = [1, 2, 4];

const UP = new THREE.Vector3(0, 1, 0);
const ORIGIN = new THREE.Vector3();
const lightRot = new THREE.Matrix4();
const lightRotInv = new THREE.Matrix4();
const center = new THREE.Vector3();
const forward = new THREE.Vector3();

export class CascadedSun {
  /**
   * @param {(x: number, z: number) => number} groundY
   */
  constructor(scene, { cascades = 3, mapSize = 4096, groundY = () => 0 } = {}) {
    this.groundY = groundY;
    this.frame = 0;
    this.lights = SPLITS[cascades].map((_, i) => {
      const light = new THREE.DirectionalLight(0xffffff, 0);
      light.castShadow = true;
      light.shadow.mapSize.set(mapSize, mapSize);
      light.shadow.autoUpdate = false;
      light.shadow.needsUpdate = true;
      light.shadow.camera.userData.cascade = i;
      light.userData.center = new THREE.Vector3(1e9, 0, 0);
      light.userData.dir = new THREE.Vector3();
      light.userData.radius = 0;
      scene.add(light, light.target);
      return light;
    });
  }

  /** light 0 shades the scene */
  get key() {
    return this.lights[0];
  }

  /** fits the cascades to the camera; dir points towards the sun */
  update(camera, dir) {
    const { lights } = this;
    this.frame++;
    lightRot.lookAt(dir, ORIGIN, UP);
    lightRotInv.copy(lightRot).invert();
    camera.getWorldDirection(forward);

    const height = Math.max(2, camera.position.y - this.groundY(camera.position.x, camera.position.z));
    // from high up, the first stretch of the view is just air
    const start = Math.max(camera.near, (height - 90) * 0.9);
    const far = THREE.MathUtils.clamp(height * 6, 1400, 5200);
    const tan = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const tan2 = tan * tan * (1 + camera.aspect * camera.aspect);
    // room for casters outside the view, more when the sun is low
    const margin = THREE.MathUtils.clamp(130 / Math.max(dir.y, 0.05), 300, 1800);

    let near = start;
    SPLITS[lights.length].forEach((split, i) => {
      const light = lights[i];
      const u = light.userData;
      const end = start + (far - start) * split;
      // smallest sphere around the slice: its size does not depend on where the
      // camera looks, which keeps the texel grid stable
      const along = Math.min(end, ((near + end) / 2) * (1 + tan2));
      let radius = Math.sqrt((end - along) ** 2 + end * end * tan2) * 1.08;
      near = end * 0.92; // overlap for the blend between cascades
      // height changes the slice all the time; resize in steps only
      radius = 2 ** (Math.ceil(Math.log2(radius) * 8) / 8);
      center.copy(camera.position).addScaledVector(forward, along);

      const stale =
        center.distanceTo(u.center) > radius * 0.05 || u.radius !== radius || u.dir.angleTo(dir) > 0.002;
      if (this.frame % CADENCE[i] !== 0 && !stale) return;
      u.center.copy(center);
      u.dir.copy(dir);
      u.radius = radius;

      const texel = (2 * radius) / light.shadow.mapSize.x;
      center.applyMatrix4(lightRotInv);
      center.x = Math.round(center.x / texel) * texel;
      center.y = Math.round(center.y / texel) * texel;
      center.applyMatrix4(lightRot);

      light.target.position.copy(center);
      light.position.copy(center).addScaledVector(dir, radius + margin);
      light.updateMatrixWorld();
      light.target.updateMatrixWorld();
      const cam = light.shadow.camera;
      const depth = 2 * radius + margin;
      if (cam.right !== radius || cam.far !== depth) {
        cam.left = cam.bottom = -radius;
        cam.right = cam.top = radius;
        cam.near = 0;
        cam.far = depth;
        cam.updateProjectionMatrix();
      }
      light.shadow.normalBias = 0.02 + texel * 1.3;
      light.shadow.bias = -(0.03 + texel * 0.6) / depth;
      light.shadow.needsUpdate = true;
    });
  }
}

/**
 * Small instanced things (people, cars, lamps) cast no visible shadow in the
 * wide cascades; leave them out there.
 */
export function castUpToCascade(mesh, last) {
  let count = 0;
  mesh.onBeforeShadow = (renderer, object, camera, shadowCamera) => {
    count = mesh.count;
    if (shadowCamera.userData.cascade > last) mesh.count = 0;
  };
  mesh.onAfterShadow = () => {
    mesh.count = count;
  };
  return mesh;
}
