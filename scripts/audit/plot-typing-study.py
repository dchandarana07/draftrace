"""Plot aggregate medians/IQR/ranges only; no participant data."""
import json, sys
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
r=json.load(open(sys.argv[1]))["cohorts"]
keys=["classroom_observed","kupa_reconstructed","markov","personality"]
labels=["Classroom · observed (76)","KUPA · reconstructed (151)","Markov bot (80)","Personality bot (80)"]
colors=["#2563eb","#0891b2","#d97706","#a855f7"]
features=[("motorCV","Short-interval variability","CV (spread / average)",False),("burstMeanChars","Uninterrupted typing runs","Mean characters per burst",True),("pausesPer100Chars","Pauses before input (2s to under 3min)","Pauses per 100 typed characters",True),("deletionsPer100Chars","Deletion / history frequency","Deletion + undo/redo events per 100 typed characters",False),("jumpsPer100Chars","Editing-position changes","Jumps per 100 typed characters",False),("correctionDelayMedianMs","Resuming after a deletion","Median milliseconds to next single insertion",False)]
fig,axes=plt.subplots(3,2,figsize=(13,10))
for ax,(feature,title,xlabel,log) in zip(axes.flat,features):
 for y,key,color in zip(range(4),keys,colors):
  v=r[key]["features"][feature]
  ax.plot([v["min"],v["max"]],[y,y],color=color,alpha=.3,lw=2)
  ax.plot([v["p25"],v["p75"]],[y,y],color=color,lw=7,solid_capstyle="round")
  ax.scatter([v["median"]],[y],color=color,s=45,edgecolor="white",zorder=3)
 ax.set_yticks(range(4),labels,fontsize=8)
 ax.set_ylim(3.6,-.6)
 if log:ax.set_xscale("log")
 ax.set_title(title,loc="left",fontsize=12,fontweight="bold")
 ax.set_xlabel(xlabel+(" · log scale" if log else ""),fontsize=9)
 ax.grid(axis="x",alpha=.15)
 for s in ["top","right","left"]:ax.spines[s].set_visible(False)
fig.suptitle("Humanized bots leave measurable patterns — with important overlap",fontsize=17,x=.025,ha="left",y=.985)
fig.text(.025,.95,"Dots: cohort median · thick lines: middle 50% · thin lines: full range. Measurable sessions only.",fontsize=10)
fig.text(.025,.017,"Exploratory comparisons, not detector accuracy. Tasks, deadlines and capture paths differ.\nClassroom data has no verified human-only labels; KUPA previously informed thresholds. Bot conditions use paired source answers.",fontsize=10,color="#475569")
fig.tight_layout(rect=(0,.065,1,.925),h_pad=2.2,w_pad=2)
fig.savefig(sys.argv[2],dpi=170,facecolor="white")
