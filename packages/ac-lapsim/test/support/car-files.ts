/** A car's data files, whole and loadable, with numbers chosen to be recognized. */

/** A small front-drive car with per-gear choices, shaped like a touring car's data. */
export const CAR: Record<string, string> = {
  "car.ini": "[BASIC]\nTOTALMASS=1050\n[FUEL]\nFUEL=30\nMAX_FUEL=60\nCONSUMPTION=0.0031\n",
  "suspensions.ini":
    "[BASIC]\nWHEELBASE=2.559\nCG_LOCATION=0.582\n[ARB]\nFRONT=25000\nREAR=8000\n" +
    "[FRONT]\nTYPE=DWB\nBASEY=-0.144\nTRACK=1.48\nSPRING_RATE=90000\nHUB_MASS=24\n" +
    // Arms meeting 1.6 m in from the wheel, 0.1 m below its center.
    "WBCAR_TOP_FRONT=0.46,0.14,0.3\nWBCAR_TOP_REAR=0.38,0.14,-0.1\nWBTYRE_TOP=0.1,0.2,0\n" +
    "WBCAR_BOTTOM_FRONT=0.5,-0.1,0.2\nWBCAR_BOTTOM_REAR=0.5,-0.1,-0.2\nWBTYRE_BOTTOM=0.1,-0.1,0\n" +
    "[REAR]\nTYPE=STRUT\nBASEY=-0.130\nTRACK=1.46\nSPRING_RATE=70000\nHUB_MASS=22\n" +
    // A strut leaning in 1 in 6; the line across it meets the arm 3.8 m in.
    "STRUT_CAR=0.2,0.5,0\nSTRUT_TYRE=0.1,-0.1,0\n" +
    "WBCAR_BOTTOM_FRONT=0.45,-0.1,0.2\nWBCAR_BOTTOM_REAR=0.45,-0.1,-0.2\nWBTYRE_BOTTOM=0.1,-0.1,0\n",
  "engine.ini":
    "[HEADER]\nPOWER_CURVE=power.lut\n[ENGINE_DATA]\nLIMITER=8500\nMINIMUM=900\nINERTIA=0.05\n",
  "power.lut": "0|82\n4000|210 ; a comment\n8500|238\n",
  "drivetrain.ini": [
    "[TRACTION]\nTYPE=FWD",
    "[GEARS]\nCOUNT=3\nGEAR_1=2.9\nGEAR_2=1.8\nGEAR_3=1.238\nFINAL=3.462",
    "[GEARBOX]\nCHANGE_UP_TIME=90\nINERTIA=0.014",
  ].join("\n"),
  "setup.ini": [
    "[GEARS]\nUSE_GEARSET=0",
    "[GEAR_1]\nRATIOS=1st.rto",
    "[GEAR_3]\nRATIOS=3rd.rto",
    "[FINAL_GEAR_RATIO]\nRATIOS=final.rto",
    "[FRONT_BIAS]\nMIN=70\nMAX=85\nSTEP=1",
    "[FUEL]\nMIN=1\nMAX=60\nSTEP=1",
    "[WING_1]\nMIN=0\nMAX=10\nSTEP=1",
  ].join("\n"),
  "1st.rto": "13//38|2.923 ; Hewland\n13//37|2.9\n",
  "3rd.rto": "18//25|1.389\n21//26|1.238\n17//19|1.118\n",
  "final.rto": "; ratios from the bevel\n13/45|3.462\n13/44|3.385\n",
  // Not named by setup.ini, and malformed: never read.
  "ratios.rto": "this is not a ratio\n",
  "aero.ini": [
    "[WING_0]\nNAME=BODY\nPOSITION=0,0,0\nCHORD=1\nSPAN=2\nLUT_AOA_CL=body_cl.lut\nLUT_GH_CL=\nCL_GAIN=0",
    "LUT_AOA_CD=body_cd.lut\nLUT_GH_CD=\nCD_GAIN=0.318\nANGLE=0",
    "[WING_1]\nNAME=FRONT\nPOSITION=0,-0.367,1.67\nCHORD=0.6\nSPAN=2\nLUT_AOA_CL=front_cl.lut\nLUT_GH_CL=front_gh.lut",
    "CL_GAIN=0.397\nLUT_AOA_CD=front_cd.lut\nLUT_GH_CD=\nCD_GAIN=0.005\nANGLE=0",
  ].join("\n"),
  "body_cl.lut": "-10|0\n10|0\n",
  "body_cd.lut": "-10|1\n10|1\n",
  "front_cl.lut": "-10|0.5\n10|1.5\n",
  "front_cd.lut": "-10|1\n10|1\n",
  "front_gh.lut": "0|0\n0.04|1.2\n0.12|0.4\n",
  "tyres.ini": [
    "[HEADER]\nVERSION=10",
    "[COMPOUND_DEFAULT]\nINDEX=1",
    tire("FRONT", 1.5),
    tire("REAR", 1.5),
    tire("FRONT_1", 1.585),
    tire("REAR_1", 1.57),
  ].join("\n"),
  "brakes.ini": "[DATA]\nMAX_TORQUE=2250\nFRONT_SHARE=0.78\n",
}

export function tire(section: string, grip: number): string {
  return (
    `[${section}]\nRADIUS=0.325\nWIDTH=0.208\nDX_REF=${grip}\nDY_REF=${grip}\nFZ0=3243\n` +
    "LS_EXPX=0.7609\nLS_EXPY=0.7441\nROLLING_RESISTANCE_0=7\nROLLING_RESISTANCE_1=0.001063\nFRICTION_LIMIT_ANGLE=7.97\nANGULAR_INERTIA=1.45\nRATE=244669\nFALLOFF_LEVEL=0.85"
  )
}
