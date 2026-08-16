/**
 * Realistic source documents for the end-to-end tests.
 *
 * Written as the messy, inconsistent text real extraction produces — the same
 * skill spelled three ways across three documents, a role title that changes
 * between an old resume and a newer certificate, dates in mixed formats. That
 * inconsistency is the thing the pipeline exists to resolve, so testing against
 * clean, pre-normalized text would test nothing.
 */

export const RESUME = `PRIYA NARAYANAN
priya.narayanan@example.com | +91 98220 41055 | Pune, India
github.com/priyan | linkedin.com/in/priyanarayanan

SUMMARY
Final year Computer Science student focused on machine learning and backend systems.

TECHNICAL SKILLS
Python, JavaScript, TensorFlow, PostgreSQL, Docker, Git, Flask, React

EXPERIENCE
Intern, Nexora Technologies Pvt Ltd
June 2024 - August 2024
- Built internal reporting tools using Python and PostgreSQL
- Wrote automated tests for the billing service

PROJECTS
Crop Disease Detector
Jan 2024 - April 2024
Trained an image classification model to identify leaf disease from field photographs.
Technologies: Python, TensorFlow, OpenCV

Campus Bus Tracker
2023
A React web app showing live shuttle positions across campus.
Technologies: React, JavaScript, Flask

EDUCATION
B.E. Computer Science, Pune Institute of Technology
2021 - 2025
CGPA: 8.4

CERTIFICATIONS
Machine Learning Specialization, Coursera, 2024
`;

/**
 * A certificate naming the same skill differently ("Python Programming" versus
 * the resume's plain "Python") — the deduplication case from the spec.
 */
export const CERTIFICATE = `CERTIFICATE OF COMPLETION

This is to certify that

Priya Narayanan

has successfully completed the course

Advanced Python Programming

Issued by DataCamp Inc.
Date of completion: 12 March 2024
Credential ID: DC-4471-PY-2024
Verify at https://datacamp.com/certificate/DC-4471-PY-2024
`;

/**
 * An internship letter that states a *more specific* role title than the older
 * resume did. Exercises conflict detection: "Intern" versus "Software
 * Engineering Intern" for the same organization.
 */
export const INTERNSHIP_LETTER = `NEXORA TECHNOLOGIES PVT LTD
Pune, Maharashtra

INTERNSHIP COMPLETION LETTER

Date: 30 August 2024

This is to certify that Priya Narayanan worked with Nexora Technologies as a
Software Engineering Intern from 03 June 2024 to 30 August 2024.

During the internship she was responsible for:
- Designing and building an internal reporting service in Python
- Migrating the billing data model to PostgreSQL
- Adding automated test coverage for the billing service
- Deploying the reporting service with Docker

Technologies used: Python, PostgreSQL, Docker, Flask

We found her work to be thorough and reliable.

Ramesh Iyer
Engineering Manager
`;

/** A project report with the full problem/solution/outcome narrative. */
export const PROJECT_REPORT = `CROP DISEASE DETECTOR
Final Year Project Report

Problem
Smallholder farmers in Maharashtra lack access to timely plant pathology advice,
and misdiagnosed leaf disease leads to unnecessary pesticide application.

Solution
We built an image classification system that identifies five common leaf diseases
from a photograph taken on a mobile phone. The model was trained on 3200 labelled
field images collected across four districts.

My Role
I was responsible for the model training pipeline and the evaluation harness.

Technologies
Python, TensorFlow, OpenCV, Flask

Results
The model reached 91% accuracy on the held-out test set of 640 images.

Team
Priya Narayanan, Arjun Mehta, Sneha Kulkarni

Duration
January 2024 to April 2024
`;

/** A document with no professional content — the extractor should find nothing. */
export const IRRELEVANT = `Shopping list for Saturday

milk
bread
two kilos of rice
washing powder
call the plumber about the kitchen tap
`;

/** Simulates a scanned page that produced almost no readable text. */
export const UNREADABLE = `.`;
