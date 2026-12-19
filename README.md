# Evaluating New Information — The Vantage Point

An interactive 3D explainer exploring a practical mental model for evaluating new claims without fusing your identity to a fixed position.

Live site: https://perspective.proteastar.com/

## The Core Idea

When you encounter a new claim from a person or media platform, you can estimate how believable it seems on a **0% to 100% confidence scale** and slide that marker left or right as new evidence arrives.

The key distinction is where **you** stand: instead of stepping onto the scale and defending a spot on the line, you hold your position at the **Vantage Point**, outside the confidence interval, keeping the entire 0%–100% spectrum in view.

## Build

```bash
npm install
npm test
npm run build
```

3D assets are generated via `tools/blender/build_models.py` and exported as clean, metadata-stripped `.glb` files in `assets/models/`.
